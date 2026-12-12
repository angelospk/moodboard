// Client-side data helpers (browser and tests). The PocketBase client acts as the signed-in user, so
// the collection API rules and the server hooks limit every call to the user's own rows and files.
import type PocketBase from 'pocketbase';
import { compressImage } from '#lib/compress.js';
import { t } from '#lib/i18n.js';
import { cleanSourceProject, sourceProjectNames } from '#lib/sourceProjects.js';
import type { RecordModel } from 'pocketbase';
import type { Crop, Inspiration, Project, Suggestion } from '#lib/types.js';

const PROD_API = 'https://moodboard-api.haroldpoi.dev';
/** Host of the image bucket (Cloudflare R2). VITE_IMAGE_CDN overrides it; '' turns it off. */
export const IMAGE_CDN: string = import.meta.env.VITE_IMAGE_CDN ?? 'https://images.haroldpoi.dev';

/** The image host for a client: the CDN only for the production API. Any other backend (local
 *  server, tests) serves its own files. */
export function cdnFor(pb: Pick<PocketBase, 'baseURL'>): string {
	return pb.baseURL === PROD_API ? IMAGE_CDN : '';
}

export const IMAGE_EXT: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'image/avif': 'avif'
};
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type NewFields = Partial<
	Pick<Inspiration, 'project_id' | 'note' | 'tags' | 'level' | 'regions' | 'source_url' | 'source_title' | 'source_project' | 'image_url' | 'crop'>
>;

/** Trim, lowercase and dedupe tags; keep at most 30. */
export function cleanTags(tags: string[] = []): string[] {
	return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 30);
}

/** Throws a user-readable (Greek) message when the file cannot be stored. With `beforeCompress`, the
 *  size of a file that compressImage can shrink (not a GIF) is not checked: the limit applies to
 *  the bytes uploaded, and createInspiration checks them. */
export function checkImage(file: Blob, beforeCompress = false): string {
	const ext = IMAGE_EXT[file.type];
	if (!ext) throw new Error(t('err.imageType'));
	if (file.size > MAX_IMAGE_BYTES && !(beforeCompress && file.type !== 'image/gif')) throw new Error(t('err.imageSize'));
	return ext;
}

export function msg(e: unknown): string {
	const r = e as { response?: { message?: string; data?: Record<string, { message?: string }> }; message?: string };
	const field = r.response?.data && Object.entries(r.response.data)[0];
	if (field) return `${field[0]}: ${field[1]?.message ?? ''}`.trim();
	return r.response?.message || r.message || t('common.unknownError');
}

/** A PocketBase inspirations record in the app's shape. `image_path` is the stored file name: it is
 *  unique per image, so it keys image URLs (see imageUrls). Empty relation/select values become null. */
export function toInspiration(r: RecordModel): Inspiration {
	return {
		id: r.id,
		project_id: r.project_id || null,
		image_path: r.image ?? '',
		source_url: r.source_url || null,
		source_title: r.source_title || null,
		source_project: r.source_project || null,
		image_url: r.image_url || null,
		crop: toCrop(r.crop),
		note: r.note ?? '',
		tags: Array.isArray(r.tags) ? r.tags : [],
		level: r.level || null,
		regions: Array.isArray(r.regions) ? r.regions : [],
		suggestion: toSuggestion(r.suggestion),
		colors: toColors(r.colors),
		group_with: r.group_with ?? '',
		created_at: r.created_at,
		updated_at: r.updated_at,
		...(r.ver ? { ver: String(r.ver) } : {})
	};
}

function toColors(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c)).map((c) => c.toLowerCase()) : [];
}

function toSuggestion(v: unknown): Suggestion | null {
	const s = v as Partial<Suggestion> | null;
	if (!s || typeof s !== 'object' || (s.level != null && typeof s.level !== 'string')) return null;
	const tags = Array.isArray(s.tags) ? s.tags.filter((t): t is string => typeof t === 'string') : [];
	return s.level || tags.length ? { level: s.level || null, tags } : null;
}

/** The level and tags after accepting a suggestion: its level (if any) and the union of the tags. */
export function acceptSuggestion(cur: Pick<Inspiration, 'level' | 'tags'>, s: Suggestion): Pick<Inspiration, 'level' | 'tags'> {
	return { level: s.level ?? cur.level, tags: cleanTags([...cur.tags, ...s.tags]) };
}

function toCrop(v: unknown): Crop | null {
	const c = v as Partial<Crop> | null;
	return c && typeof c === 'object' && [c.x, c.y, c.w, c.h].every((n) => typeof n === 'number')
		? { x: c.x!, y: c.y!, w: c.w!, h: c.h! }
		: null;
}

export function toProject(r: RecordModel): Project {
	return {
		id: r.id,
		name: r.name,
		description: r.description ?? '',
		archived: !!r.archived,
		described_images: r.described_images ?? 0,
		created_at: r.created_at
	};
}

/** The user's projects, by name. */
export async function listProjects(pb: PocketBase): Promise<Project[]> {
	const rows = await pb.collection('projects').getFullList({ sort: 'name,id' });
	return rows.map(toProject);
}

/** Create a project for the signed-in user. */
export async function createProject(pb: PocketBase, userId: string, name: string, description = ''): Promise<Project> {
	try {
		return toProject(await pb.collection('projects').create({ user_id: userId, name: name.trim(), description }));
	} catch (e) {
		throw new Error(t('err.createProject', { msg: msg(e) }));
	}
}

/** Save a project's description (what unites its images; the public board shows it). */
/** Save the description; `images` (the project's image count now) marks what it was written for. */
export async function setProjectDescription(pb: PocketBase, id: string, description: string, images?: number): Promise<Project> {
	const fields: Record<string, unknown> = { description: description.trim() };
	if (images !== undefined) fields.described_images = images;
	return toProject(await pb.collection('projects').update(id, fields));
}

/** The owner keeps the description as it is: no refresh offer until the project grows again. */
export async function markDescribed(pb: PocketBase, id: string, images: number): Promise<Project> {
	return toProject(await pb.collection('projects').update(id, { described_images: images }));
}

/** Rename a project. A name another project already has is refused. */
export async function renameProject(pb: PocketBase, id: string, name: string): Promise<Project> {
	try {
		return toProject(await pb.collection('projects').update(id, { name: name.trim() }));
	} catch (e) {
		throw new Error(t('err.renameProject', { msg: msg(e) }));
	}
}

/** Put a project in the archive, or bring it back. Its images stay. */
export async function setProjectArchived(pb: PocketBase, id: string, archived: boolean): Promise<Project> {
	try {
		return toProject(await pb.collection('projects').update(id, { archived }));
	} catch (e) {
		throw new Error(t('err.archiveProject', { msg: msg(e) }));
	}
}

/** Delete a project. Its images stay, without a project. */
export async function deleteProject(pb: PocketBase, id: string): Promise<void> {
	try {
		await pb.collection('projects').delete(id);
	} catch (e) {
		throw new Error(t('err.deleteProject', { msg: msg(e) }));
	}
}

/** The user's inspirations, newest first: every row (no scope, 'all'), the inbox ('none') or one project. */
export async function listInspirations(pb: PocketBase, scope = 'all'): Promise<Inspiration[]> {
	const filter = scope === 'all' ? undefined : scope === 'none' ? 'project_id = ""' : pb.filter('project_id = {:p}', { p: scope });
	const rows = await pb.collection('inspirations').getFullList({ sort: '-created_at,id', filter });
	return rows.map(toInspiration);
}

/** How many images the user has per project id ('' = inbox). */
export async function projectCounts(pb: PocketBase): Promise<Record<string, number>> {
	return pb.send('/api/mb/projects/counts', {});
}

/** The source projects in use, for autocomplete: most used first. Reads one small column only. */
export async function listSourceProjectNames(pb: PocketBase): Promise<string[]> {
	const rows = await pb.collection('inspirations').getFullList({
		fields: 'id,source_project',
		filter: 'source_project != ""',
		sort: 'id'
	});
	return sourceProjectNames(rows.map((r) => ({ source_project: r.source_project || null })));
}

/** The inspirations with these ids, in the order of `ids` (ids that are not the user's are left out). */
export async function listInspirationsByIds(pb: PocketBase, ids: string[]): Promise<Inspiration[]> {
	if (!ids.length) return [];
	const rows = await pb.collection('inspirations').getFullList({
		filter: ids.map((id) => `id = "${id.replace(/[^\w-]/g, '')}"`).join(' || ')
	});
	const byId = new Map(rows.map((r) => [r.id, toInspiration(r)]));
	return ids.flatMap((id) => byId.get(id) ?? []);
}

/** One inspiration, or null when it does not exist or is not the user's. */
export async function getInspiration(pb: PocketBase, id: string): Promise<Inspiration | null> {
	try {
		return toInspiration(await pb.collection('inspirations').getOne(id));
	} catch (e) {
		if ((e as { status?: number }).status === 404) return null;
		throw new Error(msg(e));
	}
}

// File tokens last 7 days (server setting). One token per user and server, reused until a day
// before it ends: image URLs then stay the same across visits, and the browser serves them from
// its cache (PocketBase sends max-age=30 days). Kept in localStorage (shared by all tabs, so a
// sign-in in one tab renews it for all); in memory only when storage is unavailable.
const DAY = 24 * 3600_000;
const tokens = new Map<string, { token: string; exp: number }>();
const pending = new Map<string, Promise<string>>();

function tokenKey(pb: PocketBase): string {
	return `mb_file_token:${pb.baseURL}:${pb.authStore.record?.id ?? ''}`;
}

function jwtExp(token: string): number {
	try {
		const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
		return Number(JSON.parse(atob(body)).exp) * 1000 || 0;
	} catch {
		return 0;
	}
}

function storage(): Storage | null {
	try {
		return typeof localStorage === 'undefined' ? null : localStorage;
	} catch {
		return null;
	}
}

/** A file token for the signed-in user, from the cache when it still has more than a day left. */
export async function fileToken(pb: PocketBase): Promise<string> {
	const key = tokenKey(pb);
	const fresh = (v: { token: string; exp: number } | null | undefined) => !!v && v.exp - Date.now() > DAY;
	// localStorage first: it is shared by all tabs, so a token renewed in one (e.g. after a new
	// sign-in) reaches the others. Memory only when storage is unavailable.
	const store = storage();
	let hit: { token: string; exp: number } | undefined;
	if (store) {
		try {
			hit = JSON.parse(store.getItem(key) ?? 'null') ?? undefined;
		} catch {
			hit = undefined;
		}
	} else hit = tokens.get(key);
	if (fresh(hit)) {
		tokens.set(key, hit!);
		return hit!.token;
	}
	let p = pending.get(key);
	if (!p) {
		p = pb.files
			.getToken()
			.then((token) => {
				const v = { token, exp: jwtExp(token) };
				tokens.set(key, v);
				try {
					storage()?.setItem(key, JSON.stringify(v));
				} catch {
					/* private mode: memory only */
				}
				return token;
			})
			.finally(() => pending.delete(key));
		pending.set(key, p);
	}
	return p;
}

/** Drop the cached file token of the signed-in user (after a sign-in: the old one may be invalid). */
export function forgetFileToken(pb: PocketBase) {
	const key = tokenKey(pb);
	tokens.delete(key);
	try {
		storage()?.removeItem(key);
	} catch {
		/* ignore */
	}
}

/** Signed image urls (see server/mb/imagesign.go) are off unless the build sets VITE_IMAGE_SIGNED=1:
 *  only then does the app ask the server for signatures, so a page load makes no extra request. */
export const SIGNED_IMAGES: boolean = import.meta.env.VITE_IMAGE_SIGNED === '1';

/** Signatures for CDN image urls ("exp=..&sig=.."), by backend, user and file ("<id>/<image_path>"). */
const imageSigs = new Map<string, { query: string; exp: number }>();
const MAX_SIGN_IDS = 2000;

type SignRow = Pick<Inspiration, 'id' | 'image_path'>;

/** The server's signatures for these records' CDN urls, by "<id>/<image_path>", from memory while
 *  they have more than an hour left. The key names the file, so a replaced file never gets the old
 *  file's signature. A file without one (signing off on the server, an older server, an error) is
 *  left out: its plain url works as long as the image Worker does not require signatures. */
async function signedQueries(pb: PocketBase, rows: SignRow[]): Promise<Record<string, string>> {
	const prefix = `${pb.baseURL}:${pb.authStore?.record?.id ?? ''}:`;
	const out: Record<string, string> = {};
	const missing = new Set<string>();
	for (const r of rows) {
		const file = `${r.id}/${r.image_path}`;
		const hit = imageSigs.get(prefix + file);
		if (hit && hit.exp * 1000 - Date.now() > 3600_000) out[file] = hit.query;
		else missing.add(r.id);
	}
	const ids = [...missing];
	try {
		for (let i = 0; i < ids.length; i += MAX_SIGN_IDS) {
			const got = await pb.send<Record<string, string>>('/api/mb/images/signed', {
				method: 'POST',
				body: { ids: ids.slice(i, i + MAX_SIGN_IDS) }
			});
			for (const [file, query] of Object.entries(got ?? {})) {
				const exp = Number(new URLSearchParams(query).get('exp'));
				if (!exp) continue;
				imageSigs.set(prefix + file, { query, exp });
				out[file] = query;
			}
		}
	} catch {
		/* plain urls for the rest */
	}
	return out;
}

/** Image URL per `image_path`, all with the same cached file token. */
export async function imageUrls(pb: PocketBase, rows: Inspiration[], signed = SIGNED_IMAGES): Promise<Record<string, string>> {
	if (!rows.length) return {};
	const cdn = cdnFor(pb);
	// CDN urls carry no token, so a failed token request cannot hide the images.
	const token = cdn ? '' : await fileToken(pb);
	const sigs = cdn && signed ? await signedQueries(pb, rows.filter((r) => r.image_path)) : {};
	const out: Record<string, string> = {};
	for (const r of rows) {
		if (r.image_path) out[r.image_path] = imageUrl(pb, r, token, cdn, sigs[`${r.id}/${r.image_path}`]);
	}
	return out;
}

/** A signed CDN url that ends within 5 minutes (a tab left open), with a new signature; any other url
 *  as it is, with no request. Used before the viewer loads a size it has not loaded yet. */
export async function renewedUrl(pb: PocketBase, url: string, now = Date.now()): Promise<string> {
	if (!/^https?:/.test(url)) return url;
	const u = new URL(url);
	const exp = Number(u.searchParams.get('exp'));
	const m = /^\/mbinspirations\/([^/]+)\/([^/]+)$/.exec(u.pathname);
	if (!exp || !m || exp * 1000 - now > 300_000) return url;
	let row: SignRow;
	try {
		row = { id: m[1], image_path: decodeURIComponent(m[2]) };
	} catch {
		return url;
	}
	const query = (await signedQueries(pb, [row]))[`${row.id}/${row.image_path}`];
	if (!query) return url;
	const fresh = new URLSearchParams(query);
	u.searchParams.set('exp', fresh.get('exp') ?? '');
	u.searchParams.set('sig', fresh.get('sig') ?? '');
	return u.toString();
}

/** A CDN url with another size; its signature (exp, sig) stays. */
function withWidth(url: string, w: string): string {
	const u = new URL(url);
	u.searchParams.set('w', w);
	return u.toString();
}

/** Does this URL take the shared ?w=480|2048|4096 sizes? The private images on the CDN and the public
 *  board images do (both Workers share worker/src/policy.js); the API's own /api/files/ URLs do not. */
export function usesWidthParam(url: string, cdn: string): boolean {
	return (!!cdn && url.startsWith(`${cdn}/`)) || /\/api\/mb\/public\/[^/]+\/files\/[^/]+$/.test(new URL(url).pathname);
}

/** The 480px-wide thumbnail of a server image URL; other URLs (local blob: previews) stay as they are.
 *  Other query parts (?v=, a signature) are kept. */
export function thumbUrl(url: string | null | undefined, cdn = IMAGE_CDN): string | null {
	if (!url) return null;
	if (!/^https?:/.test(url)) return url;
	if (usesWidthParam(url, cdn)) return withWidth(url, '480');
	const u = new URL(url);
	u.searchParams.set('thumb', '480x0');
	return u.toString();
}

/** The largest copy of an image URL, for zooming in the viewer: the 4096 px copy (CDN or public board),
 *  or the API's original file. Other URLs (blob: previews) stay as they are. */
export function hiResUrl(url: string | null | undefined, cdn = IMAGE_CDN): string | null {
	if (!url) return null;
	if (!/^https?:/.test(url)) return url;
	if (usesWidthParam(url, cdn)) return withWidth(url, '4096');
	const u = new URL(url);
	u.searchParams.delete('thumb');
	return u.toString();
}

export function imageUrl(
	pb: PocketBase,
	r: Pick<Inspiration, 'id' | 'image_path'>,
	token: string,
	cdn = cdnFor(pb),
	signed?: string
): string {
	// The CDN (Cloudflare R2) serves the file by its unguessable path: no file token. `signed` is the
	// server's "exp=..&sig=.." for it, which the image Worker can require (see signedQueries).
	// ?w=2048: the image Worker sends it at most 2048 px wide, as AVIF or WebP (about 15x smaller than a PNG).
	if (cdn) return `${cdn}/mbinspirations/${r.id}/${encodeURIComponent(r.image_path)}?w=2048${signed ? `&${signed}` : ''}`;
	return pb.files.getURL({ id: r.id, collectionName: 'inspirations' }, r.image_path, { token });
}

function form(fields: Record<string, unknown>, file?: Blob): FormData {
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) {
		if (v === undefined) continue;
		fd.append(k, v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
	}
	if (file) fd.append('image', file, `image.${IMAGE_EXT[file.type]}`);
	return fd;
}

/** A new record id, made in the browser (PocketBase's format: 15 chars a-z0-9). With it a card can
 *  show before its upload ends, under the id it will keep. */
export function newId(): string {
	const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
	const bytes = crypto.getRandomValues(new Uint8Array(15));
	return Array.from(bytes, (b) => abc[b % abc.length]).join('');
}

/** Upload the image and create the row in one request; returns the stored row. */
export async function createInspiration(
	pb: PocketBase,
	userId: string,
	file: Blob,
	fields: NewFields & { id?: string }
): Promise<Inspiration> {
	const small = await compressImage(file);
	checkImage(small);
	try {
		const rec = await pb.collection('inspirations').create(
			form({ ...fields, source_project: cleanSourceProject(fields.source_project), user_id: userId, note: (fields.note ?? '').trim(), tags: cleanTags(fields.tags), regions: fields.regions ?? [] }, small)
		);
		return toInspiration(rec);
	} catch (e) {
		throw new Error(t('err.save', { msg: msg(e) }));
	}
}

/** Duplicate an inspiration (image file too) into `projectId`. The original stays as it is. */
export async function copyInspiration(
	pb: PocketBase,
	_userId: string,
	id: string,
	projectId: string | null
): Promise<{ id: string }> {
	try {
		return await pb.send<{ id: string }>(`/api/mb/inspirations/${encodeURIComponent(id)}/copy`, {
			method: 'POST',
			body: { project_id: projectId }
		});
	} catch (e) {
		throw new Error(t('err.copy', { msg: msg(e) }));
	}
}

/** The user's past tags, most used first (for one-click chips). */
export async function userTags(pb: PocketBase): Promise<string[]> {
	return pb.send<string[]>('/api/mb/tags', { method: 'GET' });
}

export interface NodePosition {
	/** 'i:<inspiration id>', 't:<tag>' or 'p:<project id>'. */
	key: string;
	x: number;
	y: number;
}

/** Store where the user placed nodes on one map. scope = project id, 'all' or 'none'. */
export async function savePositions(pb: PocketBase, scope: string, positions: NodePosition[]) {
	const rows = positions.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
	if (!rows.length) return;
	try {
		await pb.send('/api/mb/positions', { method: 'POST', body: { scope, positions: rows } });
	} catch (e) {
		throw new Error(msg(e));
	}
}

/** Forget nodes' saved positions: in one scope, or in every scope when scope is null. */
export async function deletePosition(pb: PocketBase, scope: string | null, key: string | string[]) {
	const keys = Array.isArray(key) ? key : [key];
	if (!keys.length) return;
	try {
		await pb.send('/api/mb/positions/delete', { method: 'POST', body: { scope: scope ?? '', keys } });
	} catch (e) {
		throw new Error(msg(e));
	}
}

/** Saved node positions of one map, by node key. */
export async function loadPositions(pb: PocketBase, scope: string): Promise<Record<string, { x: number; y: number }>> {
	const rows = await pb.collection('map_positions').getFullList({ filter: pb.filter('scope = {:s}', { s: scope }) });
	const out: Record<string, { x: number; y: number }> = {};
	for (const r of rows) out[r.node_key] = { x: r.x, y: r.y };
	return out;
}

export type EditableFields = Partial<
	Pick<Inspiration, 'note' | 'tags' | 'level' | 'regions' | 'project_id' | 'crop' | 'suggestion' | 'source_url' | 'source_title' | 'source_project'>
>;

/** Save edits to one inspiration and return the updated row. Throws when it is not the caller's. */
export async function updateInspiration(pb: PocketBase, id: string, fields: EditableFields): Promise<Inspiration> {
	const patch: Record<string, unknown> = { ...fields };
	if (fields.note !== undefined) patch.note = fields.note.trim();
	if (fields.tags !== undefined) patch.tags = cleanTags(fields.tags);
	if (fields.project_id !== undefined) patch.project_id = fields.project_id ?? '';
	if (fields.level !== undefined) patch.level = fields.level ?? '';
	if (fields.source_url !== undefined) patch.source_url = fields.source_url ?? '';
	if (fields.source_title !== undefined) patch.source_title = fields.source_title?.trim() ?? '';
	if (fields.source_project !== undefined) patch.source_project = cleanSourceProject(fields.source_project) ?? '';
	try {
		return toInspiration(await pb.collection('inspirations').update(id, patch));
	} catch (e) {
		if ((e as { status?: number }).status === 404) throw new Error(t('err.imageNotFound'));
		throw new Error(t('err.save', { msg: msg(e) }));
	}
}

/** The same edit on several images at once. Each image is saved on its own: `failed` lists the ids
 *  that could not be changed (not the caller's, deleted, offline); the others keep the change. */
export async function updateMany(
	pb: PocketBase,
	ids: string[],
	fields: EditableFields
): Promise<{ ok: string[]; failed: string[] }> {
	const results = await Promise.allSettled(ids.map((id) => updateInspiration(pb, id, fields)));
	const out = { ok: [] as string[], failed: [] as string[] };
	results.forEach((r, i) => (r.status === 'fulfilled' ? out.ok : out.failed).push(ids[i]));
	return out;
}

/** A source address the user typed, as a safe http(s) URL: a bare host gets https://. Null when it
 *  is not a web address (other schemes, spaces, empty). */
export function cleanSource(text: string): string | null {
	const s = text.trim();
	if (!s) return null;
	const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `https://${s}`;
	try {
		const u = new URL(withScheme);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
		if (!u.hostname.includes('.') || /\s/.test(s)) return null;
		return withScheme;
	} catch {
		return null;
	}
}

/** Delete the row; PocketBase removes its image file. Throws when it is not the caller's. */
export async function deleteInspiration(pb: PocketBase, id: string): Promise<void> {
	try {
		await pb.collection('inspirations').delete(id);
	} catch (e) {
		if ((e as { status?: number }).status === 404) throw new Error(t('err.imageNotFound'));
		throw new Error(t('err.delete', { msg: msg(e) }));
	}
}

/** Sign up with an invite code, then sign in. */
export async function signUp(pb: PocketBase, email: string, password: string, invite: string) {
	try {
		await pb.collection('users').create({ email, password, passwordConfirm: password, invite: invite.trim() });
	} catch (e) {
		throw new Error(msg(e));
	}
	await pb.collection('users').authWithPassword(email, password);
}

/** Should a realtime row replace the shown one? Only when it is strictly newer, so a late echo of
 *  an older save never overwrites a newer local state. */
export function isNewer(incoming: Pick<Inspiration, 'updated_at'>, shown: Pick<Inspiration, 'updated_at'> | undefined) {
	return !shown || incoming.updated_at > shown.updated_at;
}
