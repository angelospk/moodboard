import { describe, expect, it } from 'vitest';
import { descriptionNudge } from '../src/lib/describe';

describe('descriptionNudge (when to offer a new description draft)', () => {
	it('stays quiet while few images came since the last description', () => {
		expect(descriptionNudge({ images: 24, described: 20, hasText: true })).toBe(0);
	});

	it('offers a refresh after enough new images, and says how many', () => {
		expect(descriptionNudge({ images: 28, described: 20, hasText: true })).toBe(8);
	});

	it('needs new images to be a real share of a large project', () => {
		// 6 new on top of 100: the project did not change its character.
		expect(descriptionNudge({ images: 106, described: 100, hasText: true })).toBe(0);
		expect(descriptionNudge({ images: 125, described: 100, hasText: true })).toBe(25);
	});

	it('a description written at creation (no images then) is refreshed once images arrive', () => {
		expect(descriptionNudge({ images: 4, described: 0, hasText: true })).toBe(0);
		expect(descriptionNudge({ images: 5, described: 0, hasText: true })).toBe(5);
	});

	it('offers a first description for a project that has images but no text', () => {
		expect(descriptionNudge({ images: 3, described: 0, hasText: false })).toBe(0);
		expect(descriptionNudge({ images: 7, described: 0, hasText: false })).toBe(7);
	});

	it('an empty description the owner chose to keep stays quiet until the project grows again', () => {
		expect(descriptionNudge({ images: 7, described: 7, hasText: false })).toBe(0);
		// Grown again: the offer counts every image, since none is described.
		expect(descriptionNudge({ images: 12, described: 7, hasText: false })).toBe(12);
	});

	it('says nothing when images were removed', () => {
		expect(descriptionNudge({ images: 10, described: 30, hasText: true })).toBe(0);
	});
});
