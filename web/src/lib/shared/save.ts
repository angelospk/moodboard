// What saving an image means, the same in the web app and the extension (`@shared/save` there).
import { cleanTags } from './tags.js';

export const IMAGE_EXT: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/webp': 'webp',
	'image/gif': 'gif',
	'image/avif': 'avif'
};

/** The fields of a new inspiration row; left-out fields keep the server's defaults. */
export interface NewRow {
	user_id: string;
	id?: string;
	project_id?: string | null;
	note?: string;
	tags?: string[];
	level?: string | null;
	regions?: unknown[];
	crop?: unknown;
	source_url?: string | null;
	source_title?: string | null;
	source_project?: string | null;
	image_url?: string | null;
}

/** One multipart body that uploads the image and creates the row: note trimmed, tags cleaned, null as
 *  '', objects as JSON. An image address that is not http(s) (a screenshot, a data: URL) is left out. */
export function newRowForm(row: NewRow, file: Blob, mime = file.type): FormData {
	const fields: Record<string, unknown> = {
		...row,
		note: (row.note ?? '').trim(),
		tags: cleanTags(row.tags),
		regions: row.regions ?? [],
		image_url: /^https?:\/\//i.test(row.image_url ?? '') ? row.image_url : undefined
	};
	const fd = new FormData();
	for (const [k, v] of Object.entries(fields)) {
		if (v === undefined) continue;
		fd.append(k, v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
	}
	fd.append('image', file, `image.${IMAGE_EXT[mime] ?? 'bin'}`);
	return fd;
}

/** The project the save form starts with: the newer of the newest live project and the project of the
 *  newest image (`latest`), skipping archived ones; '' (the Inbox) when there is none. */
export function recentProject(
	projects: { id: string; created_at?: string; archived?: boolean }[],
	latest: { project_id?: string | null; created_at?: string } | null
): string {
	const live = projects.filter((p) => !p.archived);
	let best = live.reduce<(typeof live)[number] | null>((a, p) => (!a || (p.created_at ?? '') > (a.created_at ?? '') ? p : a), null);
	const owner = latest && live.find((p) => p.id === latest.project_id);
	if (owner && (latest.created_at ?? '') >= (best?.created_at ?? '')) best = owner;
	return best?.id ?? '';
}

/** The editor of one image: the map of its project (or of the Inbox) with its panel open. */
export function editorHref(row: { id: string; project_id?: string | null }): string {
	return `/map?project=${encodeURIComponent(row.project_id || 'none')}&i=${encodeURIComponent(row.id)}`;
}
