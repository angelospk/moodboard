// Grouping images by the website they came from (pure functions, no server).
import { describe, expect, it } from 'vitest';
import { hostOf, siteCounts } from '../src/lib/sources';
import type { Inspiration } from '../src/lib/types';

let n = 0;
function row(p: Partial<Inspiration>): Inspiration {
	n++;
	return {
		id: `i${n}`, project_id: null, image_path: `f${n}.png`, source_url: null, source_title: null, source_project: null, image_url: null,
		crop: null, note: '', tags: [], level: null, regions: [], created_at: `2026-11-0${(n % 9) + 1} 10:00:00.000Z`,
		updated_at: `2026-11-0${(n % 9) + 1} 10:00:00.000Z`, ...p
	};
}

describe('hostOf', () => {
	it('keeps the site name without www and ignores what is not a web page', () => {
		expect(hostOf('https://www.ArchDaily.com/123/house?x=1')).toBe('archdaily.com');
		expect(hostOf('http://pinterest.com/pin/1')).toBe('pinterest.com');
		expect(hostOf('chrome://extensions')).toBeNull();
		expect(hostOf('not a url')).toBeNull();
		expect(hostOf(null)).toBeNull();
	});
});

describe('siteCounts', () => {
	it('one entry per website with its image count, most images first, then by name; no entry for unsourced images', () => {
		const items = [
			row({ source_url: 'https://www.dezeen.com/a' }),
			row({ source_url: 'https://archdaily.com/x' }),
			row({ source_url: 'https://dezeen.com/b#g' }),
			row({ source_url: 'https://Behance.net/c' }),
			row({ source_url: null }),
			row({ source_url: 'javascript:alert(1)' })
		];
		expect(siteCounts(items)).toEqual([
			{ host: 'dezeen.com', count: 2 },
			{ host: 'archdaily.com', count: 1 },
			{ host: 'behance.net', count: 1 }
		]);
		expect(siteCounts([])).toEqual([]);
	});
});
