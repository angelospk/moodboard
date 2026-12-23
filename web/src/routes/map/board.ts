// Pure helpers for the project board: zone colours, zone anchors and the two custom forces.
import type { SimulationNodeDatum } from 'd3-force';
import type { Inspiration } from '#lib/types.js';

export interface CardNode extends SimulationNodeDatum {
	/** 'i:<inspiration id>' (the saved-position key). */
	id: string;
	item: Inspiration;
	/** The zone of a card is its first tag; null floats outside zones. */
	zone: string | null;
	/** Measured card box, world px. */
	w: number;
	h: number;
	/** Height of the picture part (the card without its notes). The layout's shape comes from it, so
	 *  showing or hiding notes only pushes cards down and never moves them to another column. */
	baseH?: number;
}

/** Zone rect padding around its cards; the top leaves room for the label. */
export const ZONE_PAD = 28;
export const ZONE_PAD_TOP = 44;
/** Free space between two zone rects. */
export const ZONE_GAP = 32;
/** Free space between two cards of the same zone. */
export const CARD_GAP = 16;

/** DESIGN.md zone palette (light). Dark mode: same hue, +18% lightness. */
export const PALETTE = ['#b4532a', '#6b7a3a', '#4e6a85', '#b08a2e', '#7a4e6e', '#5f8a74', '#a0674b', '#7d7a72'];

export interface ZoneColor {
	light: string;
	dark: string;
}

function hash(s: string) {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

/** Same hue, `amount` percentage points lighter. */
export function lighten(hex: string, amount = 18): string {
	const n = parseInt(hex.slice(1), 16);
	const r = ((n >> 16) & 255) / 255;
	const g = ((n >> 8) & 255) / 255;
	const b = (n & 255) / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	let h = 0;
	let s = 0;
	const l = (max + min) / 2;
	if (max !== min) {
		const d = max - min;
		s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
		h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
		h /= 6;
	}
	const l2 = Math.min(1, l + amount / 100);
	const q = l2 < 0.5 ? l2 * (1 + s) : l2 + s - l2 * s;
	const p = 2 * l2 - q;
	const ch = (t: number) => {
		if (t < 0) t += 1;
		if (t > 1) t -= 1;
		const v = t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p;
		return Math.round(v * 255)
			.toString(16)
			.padStart(2, '0');
	};
	return s === 0 ? `#${ch(l2)}${ch(l2)}${ch(l2)}` : `#${ch(h + 1 / 3)}${ch(h)}${ch(h - 1 / 3)}`;
}

/**
 * One colour per tag. Each tag prefers the hue its hash picks, so it keeps its colour across maps;
 * when two tags in view want the same hue, the later one (by name) takes the next free hue.
 */
export function zoneColors(tags: Iterable<string>): Map<string, ZoneColor> {
	const out = new Map<string, ZoneColor>();
	const used = new Set<number>();
	for (const t of [...new Set(tags)].sort()) {
		let i = hash(t) % PALETTE.length;
		if (used.size < PALETTE.length) {
			while (used.has(i)) i = (i + 1) % PALETTE.length;
		}
		used.add(i);
		out.set(t, { light: PALETTE[i], dark: lighten(PALETTE[i]) });
	}
	return out;
}

export interface Group {
	key: string;
	nodes: CardNode[];
}

/**
 * A target point per card. Inside its group (zone, or the untagged group) each card gets a slot in
 * masonry columns (pinned cards keep their place and get none); the groups are then laid out in
 * shelves around the origin, in rows as wide as the screen's shape asks for. When at least half of a
 * group is pinned, its free cards stack just below the pinned ones instead.
 *
 * `origins` (concept groups) keeps each zone's place between layouts: it is read, then filled with
 * the places used now. While at least half of the zones had a place, they keep it, so a group that
 * grows or shrinks by a card does not send the others to new shelves; only new zones are shelved.
 */
export function layoutTargets(
	groups: Group[],
	aspect = 1.6,
	origins?: Map<string, { x: number; y: number }>
): Map<string, { x: number; y: number }> {
	const a = Math.min(2.2, Math.max(0.4, aspect));
	const shape = Math.sqrt(Math.min(1.6, Math.max(0.8, a)));
	const base = (n: CardNode) => n.baseH ?? n.h;
	const boxes = groups.map((g) => {
		// Pinned cards stay where the user put them; only free cards get slots.
		const free = g.nodes.filter((n) => n.fx == null || n.fy == null);
		let area = 0;
		let maxW = 0;
		for (const n of free) {
			area += (n.w + CARD_GAP) * (base(n) + CARD_GAP);
			maxW = Math.max(maxW, n.w);
		}
		// Masonry: cards share one width, so each goes to the shortest column. Columns are chosen by
		// the picture heights only; the real heights (with notes) then stack in those columns.
		const colW = maxW + CARD_GAP;
		const cols = Math.max(1, Math.min(free.length, Math.round((Math.sqrt(area) * shape) / colW)));
		const baseCols = new Array<number>(cols).fill(0);
		const heights = new Array<number>(cols).fill(0);
		const slots = new Map<string, { x: number; y: number }>();
		for (const n of free) {
			let c = 0;
			for (let i = 1; i < cols; i++) if (baseCols[i] < baseCols[c] - 1) c = i;
			baseCols[c] += base(n) + CARD_GAP;
			slots.set(n.id, { x: c * colW + maxW / 2, y: heights[c] + n.h / 2 });
			heights[c] += n.h + CARD_GAP;
		}
		const innerW = cols * colW - CARD_GAP;
		const innerH = Math.max(0, Math.max(...heights) - CARD_GAP);
		const baseInnerH = Math.max(0, Math.max(...baseCols) - CARD_GAP);
		return {
			g,
			free,
			slots,
			w: innerW + ZONE_PAD * 2,
			h: innerH + ZONE_PAD + ZONE_PAD_TOP,
			baseH: baseInnerH + ZONE_PAD + ZONE_PAD_TOP
		};
	}).filter((b) => b.free.length > 0);
	type Box = (typeof boxes)[number];

	const known = origins ? boxes.filter((b) => origins.has(b.g.key)) : [];
	const keep = !!origins && known.length > 0 && known.length * 2 >= boxes.length;
	const shelved = keep ? boxes.filter((b) => !origins!.has(b.g.key)) : boxes;

	const total = shelved.reduce((s, b) => s + (b.w + ZONE_GAP) * (b.baseH + ZONE_GAP), 0);
	const rowMax = Math.max(Math.sqrt(total * a) * 1.05, ...shelved.map((b) => b.w));
	const placed: { x: number; y: number }[] = [];
	const rows: { from: number; to: number; width: number }[] = [];
	let x = 0;
	let y = 0;
	let baseY = 0;
	let rowH = 0;
	let baseRowH = 0;
	let rowStart = 0;
	for (const b of shelved) {
		if (x > 0 && x + b.w > rowMax) {
			rows.push({ from: rowStart, to: placed.length, width: x - ZONE_GAP });
			rowStart = placed.length;
			x = 0;
			y += rowH + ZONE_GAP;
			baseY += baseRowH + ZONE_GAP;
			rowH = 0;
			baseRowH = 0;
		}
		placed.push({ x, y });
		x += b.w + ZONE_GAP;
		rowH = Math.max(rowH, b.h);
		baseRowH = Math.max(baseRowH, b.baseH);
	}
	rows.push({ from: rowStart, to: placed.length, width: x - ZONE_GAP });
	// Centred on the origin by the picture-only height, so notes grow the board downward only.
	const height = baseY + baseRowH;
	const width = Math.max(0, ...rows.map((r) => r.width));
	for (const r of rows) {
		// Centre each shelf, then the whole block on the origin.
		const shift = (width - r.width) / 2 - width / 2;
		for (let i = r.from; i < r.to; i++) {
			placed[i].x += shift;
			placed[i].y -= height / 2;
		}
	}

	// A zone the user moved (every card pinned) stays where it is; free zones keep clear of it.
	const taken: Rect[] = [];
	for (const g of groups) {
		if (g.key === groupKey(null) || !g.nodes.length || !g.nodes.every((n) => n.fx != null && n.fy != null)) continue;
		const r = zoneBox(g.nodes);
		if (r) taken.push(r);
	}
	// Kept zones go back to their places; the new ones keep clear of them.
	const at = new Map<Box, { x: number; y: number }>();
	shelved.forEach((b, i) => at.set(b, placed[i]));
	if (keep) for (const b of known) at.set(b, { ...origins!.get(b.g.key)! });

	const out = new Map<string, { x: number; y: number }>();
	origins?.clear();
	// Kept zones first, in order: each keeps its place unless a grown neighbour now covers it.
	for (const b of keep ? [...known, ...shelved] : boxes) {
		let bx = at.get(b)!.x;
		let by = at.get(b)!.y;
		const pinned = b.g.nodes.filter((n) => n.fx != null && n.fy != null);
		// Mostly arranged by hand: the free cards stack just below that arrangement.
		if (pinned.length && pinned.length * 2 >= b.g.nodes.length) {
			bx = Math.min(...pinned.map((n) => (n.fx as number) - n.w / 2)) - ZONE_PAD;
			by = Math.max(...pinned.map((n) => (n.fy as number) + n.h / 2)) + CARD_GAP - ZONE_PAD_TOP;
		}
		if (taken.length) {
			const d = separateFrom({ x: bx, y: by, w: b.w, h: b.h }, taken);
			bx += d.dx;
			by += d.dy;
		}
		if (taken.length || keep) taken.push({ x: bx, y: by, w: b.w, h: b.h });
		origins?.set(b.g.key, { x: bx, y: by });
		for (const [id, s] of b.slots) out.set(id, { x: bx + ZONE_PAD + s.x, y: by + ZONE_PAD_TOP + s.y });
	}
	return out;
}

/**
 * A concept group gets a new key when its anchor image is moved to another group. Its zone place
 * (`places`, by zone key) goes to the new key when more than half of the vanished zone's images are
 * in it. `before` is the zone of each image in the last layout.
 */
export function carryPlaces(
	places: Map<string, { x: number; y: number }>,
	before: Map<string, string | null>,
	now: { id: string; zone: string | null }[]
): void {
	const live = new Set(now.map((n) => n.zone));
	const size = new Map<string, number>();
	for (const z of before.values()) if (z !== null) size.set(z, (size.get(z) ?? 0) + 1);
	const from = new Map<string, Map<string, number>>();
	for (const n of now) {
		const old = before.get(n.id);
		if (n.zone === null || old == null || live.has(old) || places.has(n.zone) || !places.has(old)) continue;
		const m = from.get(n.zone) ?? new Map<string, number>();
		m.set(old, (m.get(old) ?? 0) + 1);
		from.set(n.zone, m);
	}
	for (const [zone, m] of from) {
		for (const [old, c] of m) {
			if (c * 2 <= (size.get(old) ?? 0) || !places.has(old)) continue;
			places.set(zone, places.get(old)!);
			places.delete(old);
			break;
		}
	}
}

export const groupKey = (zone: string | null) => (zone === null ? '\u0000none' : zone);

/**
 * Pull each free card toward its slot. A damped spring, not scaled by alpha: the cards reach their
 * slots before the simulation cools, instead of freezing halfway.
 */
export function anchorForce(anchorOf: (n: CardNode) => { x: number; y: number } | undefined, strength = 0.07) {
	let nodes: CardNode[] = [];
	const force = () => {
		for (const n of nodes) {
			if (n.fx != null) continue;
			const a = anchorOf(n);
			if (!a) continue;
			n.vx = (n.vx ?? 0) + (a.x - (n.x ?? 0)) * strength;
			n.vy = (n.vy ?? 0) + (a.y - (n.y ?? 0)) * strength;
		}
	};
	force.initialize = (ns: CardNode[]) => {
		nodes = ns;
	};
	return force;
}

/** Free space two cards keep between them: small inside a group, room for two zone paddings across.
 *  Untagged cards keep the same distance from a zone as another zone does, so they never read as
 *  part of the nearest zone. */
export function gapBetween(a: CardNode, b: CardNode): { x: number; y: number } {
	if (a.zone === b.zone) return { x: CARD_GAP, y: CARD_GAP };
	return { x: ZONE_PAD * 2 + ZONE_GAP, y: ZONE_PAD + ZONE_PAD_TOP + ZONE_GAP };
}

/**
 * The view (`k` zoom, `x`/`y` screen offset) that shows `b` (world bounds) in a W×H screen. The zoom
 * stays in [minK, maxK]. A board that fits is centred; one that does not starts at its top (and at
 * its left when it is too wide), so the first thing seen is the first zone, not the middle of one.
 */
export function fitView(
	b: { minX: number; minY: number; maxX: number; maxY: number },
	W: number,
	H: number,
	o: { minK: number; maxK: number; margin: number; top: number }
): { k: number; x: number; y: number } {
	const bw = Math.max(1, b.maxX - b.minX);
	const bh = Math.max(1, b.maxY - b.minY);
	const k = Math.min(o.maxK, Math.max(o.minK, Math.min((W - o.margin * 2) / bw, (H - o.margin * 2) / bh)));
	const x = bw * k <= W - o.margin * 2 ? W / 2 - ((b.minX + b.maxX) / 2) * k : o.margin - b.minX * k;
	const y = bh * k <= H - o.margin * 2 ? H / 2 + o.top - ((b.minY + b.maxY) / 2) * k : o.margin - b.minY * k;
	return { k, x, y };
}

/**
 * Axis-aligned box collision with a sweep along x. A pinned card does not move; the card being
 * dragged (`skip`) takes no part, so it can pass over other zones. Two free cards only collide as
 * the layout settles (their slots never overlap): while it is hot they pass through each other on
 * the way to their slots instead of getting stuck behind a neighbour zone.
 */
export function rectCollide(skip: () => string | null, strength = 0.6) {
	let nodes: CardNode[] = [];
	const reach = ZONE_PAD * 2 + ZONE_GAP;
	const crossX = ZONE_PAD * 2 + ZONE_GAP;
	const crossY = ZONE_PAD + ZONE_PAD_TOP + ZONE_GAP;
	const mixedX = ZONE_PAD + CARD_GAP;
	const mixedY = ZONE_PAD_TOP + CARD_GAP;
	// Reusable per-tick buffers (avoids GC pressure across 160-tick settle & 60fps drag).
	let list: CardNode[] = [];
	let pxArr = new Float64Array(0);
	let pyArr = new Float64Array(0);
	let leftArr = new Float64Array(0);
	let order = new Int32Array(0);
	const force = (alpha: number) => {
		const freeK = alpha >= 0.03 ? 0 : 1 - alpha / 0.03;
		const s = skip();
		let n = 0;
		let anyFixed = false;
		for (let i = 0; i < nodes.length; i++) {
			const nd = nodes[i];
			if (nd.id === s) continue;
			if (nd.fx != null) anyFixed = true;
			list[n++] = nd;
		}
		list.length = n;
		// While hot (freeK === 0), only fixed-vs-free pairs can collide; if none are fixed, skip tick.
		if (n < 2 || (freeK === 0 && !anyFixed)) return;
		if (pxArr.length < n) {
			pxArr = new Float64Array(n);
			pyArr = new Float64Array(n);
			leftArr = new Float64Array(n);
			order = new Int32Array(n);
		}
		for (let i = 0; i < n; i++) {
			const nd = list[i];
			const x = (nd.x ?? 0) + (nd.vx ?? 0);
			pxArr[i] = x;
			pyArr[i] = (nd.y ?? 0) + (nd.vy ?? 0);
			leftArr[i] = x - nd.w * 0.5;
			order[i] = i;
		}
		// Insertion sort when nearly sorted (typical on consecutive ticks) or quick sort on index array.
		const idxView = order.subarray(0, n);
		idxView.sort((ai, bi) => leftArr[ai] - leftArr[bi]);
		for (let i = 0; i < n; i++) {
			const ai = idxView[i];
			const a = list[ai];
			const ax = pxArr[ai];
			const ay = pyArr[ai];
			const ahw = a.w * 0.5;
			const ahh = a.h * 0.5;
			const aRight = ax + ahw + reach;
			const aFixed = a.fx != null;
			const aZone = a.zone;
			for (let j = i + 1; j < n; j++) {
				const bi = idxView[j];
				if (leftArr[bi] > aRight) break;
				const b = list[bi];
				const bFixed = b.fx != null;
				if (aFixed && bFixed) continue;
				const k = aFixed || bFixed ? strength : strength * freeK;
				if (k === 0) continue;
				const bZone = b.zone;
				let gx: number;
				let gy: number;
				if (aZone === bZone) {
					gx = CARD_GAP;
					gy = CARD_GAP;
				} else if (aZone !== null && bZone !== null) {
					gx = crossX;
					gy = crossY;
				} else {
					gx = mixedX;
					gy = mixedY;
				}
				let dx = pxArr[bi] - ax;
				let dy = pyArr[bi] - ay;
				const ox = ahw + b.w * 0.5 + gx - Math.abs(dx);
				if (ox <= 0) continue;
				const oy = ahh + b.h * 0.5 + gy - Math.abs(dy);
				if (oy <= 0) continue;
				if (dx === 0 && dy === 0) {
					dx = (i % 2 ? 1 : -1) * 0.5;
					dy = 0.5;
				}
				const wa = aFixed ? 0 : bFixed ? 1 : 0.5;
				const wb = 1 - wa;
				if (ox < oy) {
					const p = ox * k * (dx < 0 ? -1 : 1);
					if (wa) a.vx = (a.vx ?? 0) - p * wa;
					if (wb) b.vx = (b.vx ?? 0) + p * wb;
				} else {
					const p = oy * k * (dy < 0 ? -1 : 1);
					if (wa) a.vy = (a.vy ?? 0) - p * wa;
					if (wb) b.vy = (b.vy ?? 0) + p * wb;
				}
			}
		}
	};
	force.initialize = (ns: CardNode[]) => {
		nodes = ns;
	};
	return force;
}

/** Bounding box of cards, grown by the zone padding. */
export function zoneBox(nodes: CardNode[], skipId: string | null = null) {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const n of nodes) {
		if (n.id === skipId) continue;
		const x = n.x ?? 0;
		const y = n.y ?? 0;
		minX = Math.min(minX, x - n.w / 2);
		maxX = Math.max(maxX, x + n.w / 2);
		minY = Math.min(minY, y - n.h / 2);
		maxY = Math.max(maxY, y + n.h / 2);
	}
	if (!Number.isFinite(minX)) return null;
	return {
		x: minX - ZONE_PAD,
		y: minY - ZONE_PAD_TOP,
		w: maxX - minX + ZONE_PAD * 2,
		h: maxY - minY + ZONE_PAD + ZONE_PAD_TOP
	};
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * How far to move `box` so it keeps `gap` free space from every box in `others`. Each overlap is
 * resolved by the shortest shift that does not land on another box; if every way is blocked, the
 * shortest one wins. At most a few rounds, so a crowded board cannot loop.
 */
export function separateFrom(box: Rect, others: Rect[], gap = ZONE_GAP): { dx: number; dy: number } {
	const hits = (r: Rect, o: Rect) =>
		r.x < o.x + o.w + gap && r.x + r.w + gap > o.x && r.y < o.y + o.h + gap && r.y + r.h + gap > o.y;
	let dx = 0;
	let dy = 0;
	for (let round = 0; round < 8; round++) {
		const cur = { ...box, x: box.x + dx, y: box.y + dy };
		const o = others.find((x) => hits(cur, x));
		if (!o) break;
		const ways = [
			{ dx: o.x - gap - (cur.x + cur.w), dy: 0 },
			{ dx: o.x + o.w + gap - cur.x, dy: 0 },
			{ dx: 0, dy: o.y - gap - (cur.y + cur.h) },
			{ dx: 0, dy: o.y + o.h + gap - cur.y }
		].sort((a, b) => Math.abs(a.dx + a.dy) - Math.abs(b.dx + b.dy));
		const free = ways.find((w) => !others.some((x) => hits({ ...cur, x: cur.x + w.dx, y: cur.y + w.dy }, x)));
		const way = free ?? ways[0];
		dx += way.dx;
		dy += way.dy;
	}
	// Still blocked (the ways cycled): go to the right of everything, which is always clear.
	if (others.some((x) => hits({ ...box, x: box.x + dx, y: box.y + dy }, x))) {
		const right = Math.max(...others.map((x) => x.x + x.w));
		return { dx: right + gap - box.x, dy: 0 };
	}
	return { dx, dy };
}

const searchTextCache = new WeakMap<Inspiration, string>();
/** Lowercase text of everything a search can match on one inspiration (memoized per immutable row). */
export function searchText(i: Inspiration): string {
	let cached = searchTextCache.get(i);
	if (cached === undefined) {
		cached = [i.note, i.source_title ?? '', ...(i.tags ?? []), ...(i.regions ?? []).map((r) => r.note)]
			.join(' ')
			.toLowerCase();
		searchTextCache.set(i, cached);
	}
	return cached;
}

/** True when the key event comes from a place where the user types. */
export function isTyping(target: EventTarget | null): boolean {
	const el = target instanceof Element ? target : null;
	if (!el) return false;
	if (el.closest('textarea, select, [contenteditable=""], [contenteditable="true"]')) return true;
	const input = el.closest('input');
	if (!input) return false;
	return !['checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'file', 'color'].includes(input.type);
}

/** Images per project for the project menu ('' = inbox): the server's counts, except the loaded
 *  scope, whose rows are on screen and exact ('all': every project). */
export function scopeCounts(scope: string, server: Record<string, number>, rows: Pick<Inspiration, 'project_id'>[]): Record<string, number> {
	const key = scope === 'none' ? '' : scope;
	const out: Record<string, number> = scope === 'all' ? {} : { ...server, [key]: 0 };
	for (const r of rows) {
		const k = r.project_id ?? '';
		if (scope === 'all' || k === key) out[k] = (out[k] ?? 0) + 1;
	}
	return out;
}

/** Tags of the cards in view with how many cards carry each, most used first, then by name. */
export function tagStats(items: Inspiration[]): { tag: string; count: number }[] {
	const count = new Map<string, number>();
	for (const i of items) for (const t of new Set(i.tags ?? [])) count.set(t, (count.get(t) ?? 0) + 1);
	return [...count].map(([tag, n]) => ({ tag, count: n })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** The images the full-screen viewer steps through: those with the tag (anywhere in their tags),
 *  in board order. null = every image. */
export function viewerList(items: Inspiration[], tag: string | null): Inspiration[] {
	return tag === null ? items : items.filter((i) => i.tags?.includes(tag));
}

/** True when the new rows put the same cards in the same zones: only their content changed, so
 *  the layout needs no new simulation run. */
export function sameLayout(
	old: Map<string, Pick<CardNode, 'zone'>>,
	list: Inspiration[],
	zoneOf: (i: Inspiration) => string | null = (i) => i.tags?.[0] ?? null
): boolean {
	if (old.size !== list.length) return false;
	for (const item of list) {
		const prev = old.get(`i:${item.id}`);
		if (!prev || prev.zone !== zoneOf(item)) return false;
	}
	return true;
}

/**
 * The images a search and a highlighted tag leave, in the order to step through them: best first for
 * a search by meaning (`ranked`), board order otherwise. Null when neither narrows the view.
 */
export function resultIds(
	view: Pick<Inspiration, 'id' | 'tags'>[],
	o: { matches: Set<string> | null; ranked: string[] | null; tag: string | null }
): string[] | null {
	if (o.matches === null && o.tag === null) return null;
	const ok = (i: Pick<Inspiration, 'id' | 'tags'>) =>
		(o.matches === null || o.matches.has(i.id)) && (o.tag === null || (i.tags ?? []).includes(o.tag));
	if (o.ranked && o.matches) {
		const by = new Map(view.map((i) => [i.id, i]));
		return o.ranked.filter((id) => {
			const i = by.get(id);
			return !!i && ok(i);
		});
	}
	return view.filter(ok).map((i) => i.id);
}

/** Maximum number of full-res (2048 px) hi-res overlay images kept mounted at once. */
export const HI_MAX_MOUNTED = 28;

export interface VisBounds {
	x0: number;
	y0: number;
	x1: number;
	y1: number;
}

/**
 * Bounded LRU set tracking which card IDs keep their hi-res `<img class="hi">` mounted.
 * Inserting or touching an existing ID moves it to the most-recently-used position; when
 * capacity is exceeded, the least-recently-used ID is evicted.
 */
export class HiLRU {
	private readonly map = new Map<string, true>();
	constructor(readonly max = HI_MAX_MOUNTED) {}
	get size(): number {
		return this.map.size;
	}
	has(id: string): boolean {
		return this.map.has(id);
	}
	/** Marks `id` as most-recently-used; returns true if membership changed (added or evicted). */
	touch(id: string): boolean {
		if (this.map.has(id)) {
			this.map.delete(id);
			this.map.set(id, true);
			return false;
		}
		this.map.set(id, true);
		while (this.map.size > this.max) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
		return true;
	}
	clear(): boolean {
		if (this.map.size === 0) return false;
		this.map.clear();
		return true;
	}
	values(): IterableIterator<string> {
		return this.map.keys();
	}
}

/**
 * Quantized visible world bounds (with padding of `size`), snapping outward to multiples of
 * `step` (default `size * 0.5`) so small pan/zoom frames do not re-evaluate hi-res membership.
 */
export function quantizeVisBounds(
	view: { x: number; y: number; k: number },
	stageW: number,
	stageH: number,
	size: number
): VisBounds {
	const k = view.k || 1;
	const pad = size;
	const step = Math.max(1, size * 0.5);
	const x0 = Math.floor((-view.x / k - pad) / step) * step;
	const y0 = Math.floor((-view.y / k - pad) / step) * step;
	const x1 = Math.ceil(((stageW - view.x) / k + pad) / step) * step;
	const y1 = Math.ceil(((stageH - view.y) / k + pad) / step) * step;
	return { x0, y0, x1, y1 };
}

export function boundsEqual(a: VisBounds | null, b: VisBounds | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.x0 === b.x0 && a.y0 === b.y0 && a.x1 === b.x1 && a.y1 === b.y1;
}
