import { beforeEach, describe, expect, it } from 'vitest';
import { aspectOf, rememberAspect, resetAspects } from '../src/lib/aspects';

describe('aspects (per-viewer cache of image shapes)', () => {
	beforeEach(() => resetAspects(new Map()));

	it('remembers the shape of an image', () => {
		expect(aspectOf('a')).toBeUndefined();
		rememberAspect('a', 1.5);
		expect(aspectOf('a')).toBe(1.5);
	});

	it('ignores values that are not a usable shape', () => {
		for (const v of [0, -1, NaN, Infinity, 1000]) rememberAspect('x', v);
		expect(aspectOf('x')).toBeUndefined();
	});

	it('loads what an earlier visit stored and survives bad storage', () => {
		const store = new Map<string, string>([['mb.aspects', JSON.stringify({ a: 0.75, b: 'no', c: -2 })]]);
		resetAspects(store);
		expect(aspectOf('a')).toBe(0.75);
		expect(aspectOf('b')).toBeUndefined();
		expect(aspectOf('c')).toBeUndefined();
		resetAspects(new Map([['mb.aspects', '{not json']]));
		expect(aspectOf('a')).toBeUndefined();
	});

	it('keeps at most 4000 shapes, dropping the oldest', () => {
		const store = new Map<string, string>();
		resetAspects(store);
		for (let i = 0; i < 4010; i++) rememberAspect(`k${i}`, 1);
		expect(aspectOf('k0')).toBeUndefined();
		expect(aspectOf('k4009')).toBe(1);
	});
});
