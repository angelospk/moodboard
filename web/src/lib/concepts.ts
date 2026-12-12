// Concept groups: the map can group a project's images by how they look, not by their first tag.
// The server computes the groups from the stored image vectors (no model call, instant) and names
// them in one model call, only for groups it has no name for yet. A user moves an image to another
// group by dropping it there: the image then stays with that group's anchor image.
import type PocketBase from 'pocketbase';
import type { Inspiration } from '#lib/types.js';
import { SmartSearchError } from '#lib/semantic.js';

export interface ConceptMember {
	id: string;
	/** Similarity to the group's centre, -1..1. */
	fit: number;
	/** Fits the group only loosely: drawn faint, at the end of the group. */
	weak: boolean;
	/** Moved here by the user. */
	pinned: boolean;
}

export interface ConceptGroup {
	/** Stable id of the group: its anchor image. */
	key: string;
	/** The member that stands for the group; a moved image stays with it. */
	anchor: string;
	/** '' until named. */
	name: string;
	why: string;
	members: ConceptMember[];
}

export interface ConceptsAnswer {
	/** False without the embedding consent or key. */
	enabled: boolean;
	/** Naming is possible. */
	ai: boolean;
	k: number;
	groups: ConceptGroup[];
	/** Images with no vector yet. */
	unplaced: string[];
	/** Images grouped by the vector of an older crop; the new vector is on its way. */
	pending?: string[];
	/** Tokens the naming call used (only in its answer). */
	tokens?: number;
}

export const K_MIN = 2;
export const K_MAX = 12;
export const K_DEFAULT = 6;

/** The number of groups the server will use for `n` images. */
export function clampK(k: number, n: number): number {
	if (!Number.isFinite(k)) k = K_DEFAULT;
	return Math.max(K_MIN, Math.min(Math.round(k), K_MAX, Math.floor(n / 2)));
}

async function call(pb: PocketBase, path: string, method: string, project: string, k: number): Promise<ConceptsAnswer> {
	try {
		return await pb.send<ConceptsAnswer>(path, { method, requestKey: null, query: { project, k: String(k) } });
	} catch (e) {
		const status = (e as { status?: number }).status;
		throw new SmartSearchError(status === 429 ? 'limit' : 'failed', (e as Error).message ?? '');
	}
}

/** The groups of a project ('' = every image), with the names known so far. No model call. */
export function getConcepts(pb: PocketBase, project: string, k: number): Promise<ConceptsAnswer> {
	return call(pb, '/api/mb/concepts', 'GET', project, k);
}

/** Name the groups that have no name yet (one model call, ~15-40 s), and return all of them. */
export function nameConcepts(pb: PocketBase, project: string, k: number): Promise<ConceptsAnswer> {
	return call(pb, '/api/mb/concepts/name', 'POST', project, k);
}

/** Order writes per image. Keep confirmed writes in `write`; only the latest intent reports completion or an error. */
export function groupWriter(write: (id: string, anchor: string) => Promise<unknown>) {
	const pending = new Map<string, Promise<boolean>>();
	return (id: string, anchor: string): Promise<boolean> => {
		const previous = pending.get(id) ?? Promise.resolve(false);
		const next: Promise<boolean> = previous.catch(() => false).then(async (): Promise<boolean> => {
			try {
				await write(id, anchor);
				return pending.get(id) === next;
			} catch (error) {
				if (pending.get(id) === next) throw error;
				return false;
			} finally {
				if (pending.get(id) === next) pending.delete(id);
			}
		});
		pending.set(id, next);
		return next;
	};
}

/** Zone key of «Για έλεγχο»: the images that fit their group only loosely. Not a group key. */
export const REVIEW = '~review';

export interface ConceptView {
	/** Zone of each grouped image: its group key, or REVIEW when it fits loosely. Images without a vector are not in it. */
	zoneOf: Map<string, string>;
	/** The group of each member, weak ones too (the zone of a weak image is REVIEW). */
	groupOf: Map<string, string>;
	/** Label per zone: the name, or the most common tag of its images until it has one. */
	label: Map<string, string>;
	/** Zones whose label is only the provisional tag. */
	provisional: Set<string>;
	why: Map<string, string>;
	weak: Set<string>;
	/** Board order: group by group, best fit first; the weak images (REVIEW) come last. */
	rank: Map<string, number>;
	/** Groups without a name that have an image in a zone. */
	unnamed: number;
}

export function conceptView(a: ConceptsAnswer, items: Pick<Inspiration, 'id' | 'tags'>[], reviewLabel = ''): ConceptView {
	const tagsOf = new Map(items.map((i) => [i.id, i.tags ?? []]));
	const v: ConceptView = {
		zoneOf: new Map(),
		groupOf: new Map(),
		label: new Map(),
		provisional: new Set(),
		why: new Map(),
		weak: new Set(),
		rank: new Map(),
		unnamed: 0
	};
	let r = 0;
	const weakIds: string[] = [];
	for (const g of a.groups) {
		const count = new Map<string, number>();
		let strong = 0;
		for (const m of g.members) {
			v.groupOf.set(m.id, g.key);
			if (m.weak) {
				v.weak.add(m.id);
				v.zoneOf.set(m.id, REVIEW);
				weakIds.push(m.id);
				continue;
			}
			strong++;
			v.zoneOf.set(m.id, g.key);
			v.rank.set(m.id, r++);
			for (const t of tagsOf.get(m.id) ?? []) count.set(t, (count.get(t) ?? 0) + 1);
		}
		if (g.name) {
			v.label.set(g.key, g.name);
			v.why.set(g.key, g.why);
			continue;
		}
		if (strong) v.unnamed++;
		v.provisional.add(g.key);
		const top = [...count].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
		v.label.set(g.key, top?.[0] ?? '');
	}
	for (const id of weakIds) v.rank.set(id, r++);
	if (weakIds.length) v.label.set(REVIEW, reviewLabel);
	return v;
}

/** The server can name and a group in a zone still has no name: the «Ονόμασε ομάδες» button. */
export function canName(a: ConceptsAnswer, v: ConceptView): boolean {
	return a.ai && v.unnamed > 0;
}

/** The chip row in concept mode: one chip per group with an image in view, in group order, then
 *  «Για έλεγχο» when weak images are in view. */
export function conceptChips(
	a: ConceptsAnswer,
	v: ConceptView,
	inView: Set<string>
): { tag: string; label: string; count: number }[] {
	const chips = a.groups.flatMap((g) => {
		const count = g.members.reduce((n, m) => n + (!m.weak && inView.has(m.id) ? 1 : 0), 0);
		return count ? [{ tag: g.key, label: v.label.get(g.key) ?? '', count }] : [];
	});
	const review = a.groups.reduce((n, g) => n + g.members.reduce((k, m) => k + (m.weak && inView.has(m.id) ? 1 : 0), 0), 0);
	if (review) chips.push({ tag: REVIEW, label: v.label.get(REVIEW) ?? '', count: review });
	return chips;
}

/** Keys of `next` in a stable order: the ones seen before keep their place; a new key takes the
 *  free place of the old group it shares most images with (its anchor was moved away); the rest
 *  follow. Zones then stay where they are when a group grows, shrinks or gets a new anchor. */
export function stableOrder(
	prev: string[],
	prevMembers: Map<string, string[]>,
	next: { key: string; ids: string[] }[]
): string[] {
	const now = new Set(next.map((g) => g.key));
	const slots: (string | null)[] = prev.map((k) => (now.has(k) ? k : null));
	const extra: string[] = [];
	for (const g of next) {
		if (slots.includes(g.key)) continue;
		const mine = new Set(g.ids);
		let best = -1;
		let bestShare = 0.5;
		slots.forEach((k, i) => {
			if (k !== null) return;
			const old = prevMembers.get(prev[i]) ?? [];
			const share = old.length ? old.filter((id) => mine.has(id)).length / old.length : 0;
			if (share > bestShare) [best, bestShare] = [i, share];
		});
		if (best >= 0) slots[best] = g.key;
		else extra.push(g.key);
	}
	return [...slots.filter((k): k is string => k !== null), ...extra];
}

/** What the groups depend on: the images, their crops (a crop makes a new vector) and the moves
 *  (also made on another device). A note or tag edit does not change it. */
export function conceptKeyOf(items: Pick<Inspiration, 'id' | 'group_with' | 'crop'>[]): string {
	return items.map((i) => `${i.id}:${i.group_with ?? ''}:${i.crop ? JSON.stringify(i.crop) : ''}`).join(',');
}

/** Some images have no vector yet, or one of an older crop: ask again a little later. */
export function waitsForVectors(a: ConceptsAnswer): boolean {
	return a.unplaced.length > 0 || (a.pending?.length ?? 0) > 0;
}

/** Zones whose label changed since `prev` (null: the first answer, nothing to show as changed). */
export function renamed(prev: Map<string, string> | null, next: Map<string, string>): Set<string> {
	const out = new Set<string>();
	if (!prev) return out;
	for (const [k, label] of next) if (prev.has(k) && prev.get(k) !== label) out.add(k);
	return out;
}

/** Share of the naming bar to fill after `ms`: quick at first, then slower, never full until done. */
export function namingProgress(ms: number, expectMs = 20000): number {
	return 0.92 * (1 - Math.exp((-2.3 * Math.max(0, ms)) / expectMs));
}

/** The user's choice per map scope: concept zones on or off, and how many groups. */
export interface ConceptPrefs {
	on: boolean;
	k: number;
}

const prefKey = (scope: string) => `mb.concepts:${scope}`;

export function loadConceptPrefs(scope: string): ConceptPrefs {
	try {
		const raw = JSON.parse(localStorage.getItem(prefKey(scope)) ?? 'null');
		if (raw && typeof raw.on === 'boolean' && Number.isFinite(raw.k)) return { on: raw.on, k: raw.k };
	} catch {
		/* blocked storage or bad JSON: defaults */
	}
	return { on: false, k: K_DEFAULT };
}

export function saveConceptPrefs(scope: string, p: ConceptPrefs): void {
	try {
		localStorage.setItem(prefKey(scope), JSON.stringify(p));
	} catch {
		/* blocked storage: the choice lasts this visit */
	}
}
