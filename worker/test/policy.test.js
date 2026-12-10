import { describe, expect, it } from 'vitest';
import { cfImageOptions, parseWidth, pickFormat, SIZES } from '../src/policy.js';
import * as images from '../src/images.js';

describe('shared image policy', () => {
	it('has one size table for both Workers', () => {
		expect(SIZES).toEqual({ 480: 75, 2048: 82, 4096: 85 });
		expect(images.SIZES).toBe(SIZES);
		expect(images.pickFormat).toBe(pickFormat);
	});

	it('picks AVIF, then WebP, then JPEG; WebP without a header', () => {
		expect(pickFormat('image/avif,image/webp,*/*')).toBe('avif');
		expect(pickFormat('image/avif,image/webp', { avif: false })).toBe('webp');
		expect(pickFormat('image/webp,*/*')).toBe('webp');
		expect(pickFormat('image/*')).toBe('jpeg'); // a wildcard proves nothing
		expect(pickFormat('image/avif;q=0,image/webp')).toBe('webp');
		expect(pickFormat(null)).toBe('webp');
	});

	it('reads ?w= only for the known sizes', () => {
		const u = (q) => new URL('https://x.dev/a' + q);
		expect(parseWidth(u('?w=480'))).toEqual({ width: 480, quality: 75 });
		expect(parseWidth(u('?w=2048'))).toEqual({ width: 2048, quality: 82 });
		expect(parseWidth(u('?w=4096'))).toEqual({ width: 4096, quality: 85 });
		for (const q of ['', '?w=', '?w=1600', '?w=toString', '?w=__proto__']) expect(parseWidth(u(q))).toBeNull();
	});

	it('builds the cf.image options', () => {
		expect(cfImageOptions({ width: 480, quality: 75 }, 'image/avif,image/webp')).toEqual({
			width: 480,
			fit: 'scale-down',
			format: 'avif',
			quality: 75,
			metadata: 'none'
		});
		expect(cfImageOptions({ width: 4096, quality: 85 }, null).format).toBe('webp');
	});
});
