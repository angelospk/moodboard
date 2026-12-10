// The «Πηγές» page: images grouped by the website (and page) they were saved from.
import type { Inspiration } from '#lib/types.js';

export interface SourcePage {
	url: string;
	title: string | null;
	items: Inspiration[];
}

export interface Source {
	/** Site name without `www.`, lowercase (e.g. archdaily.com). */
	host: string;
	items: Inspiration[];
	/** Distinct pages of the site, most images first. */
	pages: SourcePage[];
	/** Projects of the site's images (null = no project), most images first. */
	projects: { id: string | null; count: number }[];
	/** Newest created_at among the images. */
	last: string;
}

export type SourceSort = 'count' | 'recent';

/** The site of a web page address, or null for anything that is not an http(s) page. */
export function hostOf(url: string | null | undefined): string | null {
	if (!url) return null;
	try {
		const u = new URL(url);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
		return u.hostname.toLowerCase().replace(/^www\./, '') || null;
	} catch {
		return null;
	}
}

/** Lowercase without accents, so «μαρμαρο» finds «Μάρμαρο». */
export function fold(s: string): string {
	return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** One key per page: no `www.`, no `#…`, no trailing slash. */
export function pageKey(url: string): string {
	const u = new URL(url);
	const host = u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.toLowerCase().replace(/^www\./, '') || 'null' : 'null';
	return host + u.pathname.replace(/\/$/, '') + u.search;
}

/** Every image saved from the page `url` (same page key), whatever filters are on. */
export function itemsOfPage(items: Inspiration[], url: string): Inspiration[] {
	const key = pageKey(url);
	return items.filter((i) => hostOf(i.source_url) && pageKey(i.source_url!) === key);
}

const byCount = <T extends { count: number }>(a: T, b: T) => b.count - a.count;

export function groupSources(items: Inspiration[], sort: SourceSort = 'count'): { sources: Source[]; unsourced: Inspiration[] } {
	const sites = new Map<string, Inspiration[]>();
	const unsourced: Inspiration[] = [];
	for (const i of items) {
		const host = hostOf(i.source_url);
		if (!host) unsourced.push(i);
		else {
			const list = sites.get(host);
			if (list) list.push(i);
			else sites.set(host, [i]);
		}
	}
	const sources: Source[] = [...sites].map(([host, rows]) => {
		const pages = new Map<string, SourcePage>();
		const projects = new Map<string | null, number>();
		let last = '';
		for (const i of rows) {
			const key = pageKey(i.source_url!);
			let p = pages.get(key);
			if (!p) {
				p = { url: i.source_url!, title: null, items: [] };
				pages.set(key, p);
			}
			p.title ??= i.source_title;
			p.items.push(i);
			projects.set(i.project_id, (projects.get(i.project_id) ?? 0) + 1);
			if (i.created_at > last) last = i.created_at;
		}
		return {
			host,
			items: rows,
			pages: [...pages.values()].sort((a, b) => b.items.length - a.items.length),
			projects: [...projects].map(([id, count]) => ({ id, count })).sort(byCount),
			last
		};
	});
	sources.sort((a, b) =>
		sort === 'recent'
			? b.last.localeCompare(a.last)
			: b.items.length - a.items.length || b.last.localeCompare(a.last)
	);
	return { sources, unsourced };
}

export interface SourceFilter {
	query?: string;
	/** undefined = every project; null = only images without a project. */
	project?: string | null;
	tag?: string | null;
}

const foldedCache = new WeakMap<Inspiration, string>();
function foldedText(i: Inspiration): string {
	let s = foldedCache.get(i);
	if (s === undefined) {
		s = fold([i.source_url ?? '', i.source_title ?? '', i.note, ...i.tags, ...i.regions.map((r) => r.note ?? '')].join(' '));
		foldedCache.set(i, s);
	}
	return s;
}

export function filterItems(items: Inspiration[], f: SourceFilter): Inspiration[] {
	const q = fold(f.query?.trim() ?? '');
	return items.filter((i) => {
		if (f.project !== undefined && i.project_id !== f.project) return false;
		if (f.tag && !i.tags.includes(f.tag)) return false;
		if (!q) return true;
		return foldedText(i).includes(q);
	});
}
