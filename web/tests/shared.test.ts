// U4: one set of save rules for the web app and the extension (web/src/lib/shared, `@shared` there).
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MAX_TAGS, cleanTags, tagHints } from '../src/lib/shared/tags';
import { IMAGE_EXT, editorHref, newRowForm, recentProject } from '../src/lib/shared/save';

describe('cleanTags', () => {
	it('trims, lowercases, dedupes, drops empty ones and keeps at most 30', () => {
		expect(cleanTags([' Ξύλο ', 'ξύλο', '', '  ', 'Φως'])).toEqual(['ξύλο', 'φως']);
		expect(cleanTags(Array.from({ length: 40 }, (_, i) => `t${i}`))).toHaveLength(MAX_TAGS);
		expect(cleanTags()).toEqual([]);
	});
});

describe('tagHints', () => {
	it('offers past tags not chosen yet that contain the draft, lowercase and once each', () => {
		const past = ['Ξύλο', 'φως', 'φως ', 'σκιά', 'ξυλεία'];
		expect(tagHints(past, ['φως'], '')).toEqual(['ξύλο', 'σκιά', 'ξυλεία']);
		expect(tagHints(past, ['ΦΩΣ'], 'ξ')).toEqual(['ξύλο', 'ξυλεία']);
		expect(tagHints(Array.from({ length: 20 }, (_, i) => `t${i}`), [], '')).toHaveLength(12);
		expect(tagHints(['a', 'b', 'c'], [], '', 2)).toEqual(['a', 'b']);
	});
});

describe('newRowForm', () => {
	const png = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' });

	it('one multipart body: note trimmed, tags cleaned, null as empty, objects as JSON, the image as image.<ext>', () => {
		const fd = newRowForm(
			{ user_id: 'u1', project_id: null, note: '  φως  ', tags: ['A', 'a', ' b '], level: null, source_url: 'https://x.org/p', source_title: 'P' },
			png
		);
		expect(fd.get('user_id')).toBe('u1');
		expect(fd.get('project_id')).toBe('');
		expect(fd.get('note')).toBe('φως');
		expect(fd.get('tags')).toBe('["a","b"]');
		expect(fd.get('level')).toBe('');
		expect(fd.get('regions')).toBe('[]');
		expect(fd.get('source_url')).toBe('https://x.org/p');
		expect(fd.get('source_title')).toBe('P');
		expect((fd.get('image') as File).name).toBe('image.png');
		// Fields the caller left out are not sent (the server keeps its defaults).
		expect(fd.has('crop')).toBe(false);
		expect(fd.has('id')).toBe(false);
	});

	it('keeps an http(s) image address and drops any other (screenshot, data: URL)', () => {
		expect(newRowForm({ user_id: 'u', image_url: 'https://cdn.x/a.jpg' }, png).get('image_url')).toBe('https://cdn.x/a.jpg');
		expect(newRowForm({ user_id: 'u', image_url: 'data:image/png;base64,AA' }, png).has('image_url')).toBe(false);
		expect(newRowForm({ user_id: 'u', image_url: null }, png).has('image_url')).toBe(false);
	});

	it('names the file from the given type when the blob has none', () => {
		const bare = new Blob([new Uint8Array([1])]);
		expect((newRowForm({ user_id: 'u' }, bare, 'image/jpeg').get('image') as File).name).toBe('image.jpg');
		expect(Object.keys(IMAGE_EXT).sort()).toEqual(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
	});

	it('sends an id, a crop and regions when the caller has them', () => {
		const fd = newRowForm({ user_id: 'u', id: 'abc', crop: { x: 0, y: 0, w: 1, h: 1 }, regions: [{ x: 1 }] }, png);
		expect(fd.get('id')).toBe('abc');
		expect(fd.get('crop')).toBe('{"x":0,"y":0,"w":1,"h":1}');
		expect(fd.get('regions')).toBe('[{"x":1}]');
	});
});

describe('recentProject', () => {
	const projects = [
		{ id: 'a', created_at: '2026-01-01 10:00:00.000Z' },
		{ id: 'b', created_at: '2026-02-01 10:00:00.000Z' },
		{ id: 'c', created_at: '2026-03-01 10:00:00.000Z', archived: true }
	];

	it('takes the project of the newest image when that image is newer than the newest project', () => {
		expect(recentProject(projects, { project_id: 'a', created_at: '2026-05-01 10:00:00.000Z' })).toBe('a');
	});
	it('else the newest project that is not archived', () => {
		expect(recentProject(projects, null)).toBe('b');
		expect(recentProject(projects, { project_id: 'a', created_at: '2025-12-01 10:00:00.000Z' })).toBe('b');
		expect(recentProject(projects, { project_id: 'c', created_at: '2026-05-01 10:00:00.000Z' })).toBe('b');
		// The newest image is in the Inbox: the newest project still stands.
		expect(recentProject(projects, { project_id: '', created_at: '2026-05-01 10:00:00.000Z' })).toBe('b');
	});
	it('is empty (the Inbox) with no live project', () => {
		expect(recentProject([], null)).toBe('');
		expect(recentProject([{ id: 'c', created_at: '2026-03-01', archived: true }], null)).toBe('');
	});
});

describe('editorHref', () => {
	it('opens the image on the map of its project, or of the Inbox', () => {
		expect(editorHref({ id: 'x1', project_id: 'p1' })).toBe('/map?project=p1&i=x1');
		expect(editorHref({ id: 'x1', project_id: null })).toBe('/map?project=none&i=x1');
		expect(editorHref({ id: 'x1', project_id: '' })).toBe('/map?project=none&i=x1');
		expect(editorHref({ id: 'a&b', project_id: 'p 1' })).toBe('/map?project=p%201&i=a%26b');
	});
});

describe('shared folder boundary', () => {
	it('imports only its own files, svelte and pocketbase (the extension builds it too)', () => {
		const dir = fileURLToPath(new URL('../src/lib/shared/', import.meta.url));
		const files = readdirSync(dir);
		expect(files.length).toBeGreaterThan(0);
		for (const f of files) {
			const src = readFileSync(dir + f, 'utf8');
			for (const m of src.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g)) {
				const spec = m[1] ?? m[2];
				expect(
					/^\.\/[\w.-]+$/.test(spec) || /^svelte(\/|$)/.test(spec) || spec === 'pocketbase',
					`${f} imports "${spec}": shared files may import only ./<file>, svelte and pocketbase`
				).toBe(true);
			}
		}
	});
});
