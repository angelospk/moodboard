import { describe, expect, it } from 'vitest';
import { normTags } from '../src/lib/tags';

describe('normTags', () => {
	it('trims, lowercases, dedupes and drops empties, keeping first-seen order', () => {
		expect(normTags(' Brick , glass,BRICK,, ,Light ')).toEqual(['brick', 'glass', 'light']);
	});
	it('returns [] for an empty or separator-only string', () => {
		expect(normTags('')).toEqual([]);
		expect(normTags(' , ,, ')).toEqual([]);
	});
	it('keeps at most 30 tags', () => {
		const many = Array.from({ length: 40 }, (_, i) => `t${i}`).join(',');
		const out = normTags(many);
		expect(out).toHaveLength(30);
		expect(out[29]).toBe('t29');
	});
	it('lowercases Greek', () => {
		expect(normTags('ΜΠΕΤΟΝ, Μπετόν')).toEqual(['μπετον', 'μπετόν']);
	});
});
