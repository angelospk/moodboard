// Where images came from: their website and page (the home page's «Πηγή» filter, source projects).
import type { Inspiration } from '#lib/types.js';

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

/** Every website images were saved from, with its image count: most images first, then by name. */
export function siteCounts(items: Inspiration[]): { host: string; count: number }[] {
	const counts = new Map<string, number>();
	for (const i of items) {
		const host = hostOf(i.source_url);
		if (host) counts.set(host, (counts.get(host) ?? 0) + 1);
	}
	return [...counts].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
}
