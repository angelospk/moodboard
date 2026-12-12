// Tag rules shared by the web app and the extension (imported there as `@shared/tags`).
// Files in this folder import only each other, `svelte` and `pocketbase`: tests/shared.test.ts checks it.

export const MAX_TAGS = 30;
export const MAX_HINTS = 12;

/** Trim, lowercase and dedupe tags; drop empty ones; keep at most 30. */
export function cleanTags(tags: string[] = []): string[] {
	return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, MAX_TAGS);
}

/** Past tags to offer as chips: not chosen yet, containing the draft text, at most `max`. */
export function tagHints(suggestions: string[], chosen: string[], draft: string, max = MAX_HINTS): string[] {
	const q = draft.trim().toLowerCase();
	const have = new Set(chosen.map((t) => t.toLowerCase()));
	return [...new Set(suggestions.map((s) => s.trim().toLowerCase()))]
		.filter((s) => s && !have.has(s) && (q === '' || s.includes(q)))
		.slice(0, max);
}
