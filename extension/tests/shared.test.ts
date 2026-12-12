// U4: the popup saves with the web app's rules (web/src/lib/shared, imported as `@shared/...`).
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cleanTags } from '@shared/tags';
import { newRowForm } from '@shared/save';

const src = (p: string) => fileURLToPath(new URL(`../src/${p}`, import.meta.url));

describe('@shared', () => {
	it('resolves to the web app folder', () => {
		expect(cleanTags([' A ', 'a'])).toEqual(['a']);
		expect(newRowForm({ user_id: 'u', project_id: null }, new Blob([new Uint8Array([1])]), 'image/webp').get('project_id')).toBe('');
	});

	it('the popup has no tag input, tag rules or upload body of its own', () => {
		expect(existsSync(src('lib/TagInput.svelte'))).toBe(false);
		const app = readFileSync(src('entrypoints/popup/App.svelte'), 'utf8');
		expect(app).toContain("from '@shared/TagInput.svelte'");
		expect(app).toContain("from '@shared/ProjectPick.svelte'");
		expect(app).toMatch(/newRowForm\(/);
		expect(app).toMatch(/recentProject\(/);
		expect(app).not.toMatch(/form\.append\(/);
		expect(readFileSync(src('lib/types.ts'), 'utf8')).not.toMatch(/MIME_EXT|parseTags/);
	});
});
