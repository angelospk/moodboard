import { describe, expect, it } from 'vitest';
import { clampK, conceptView, namingProgress, renamed, type ConceptsAnswer } from '../src/lib/concepts';

const answer = (named: boolean): ConceptsAnswer => ({
	enabled: true,
	ai: true,
	k: 2,
	unplaced: ['z'],
	groups: [
		{
			key: 'a1',
			anchor: 'a1',
			name: named ? 'Πέτρα και θάλασσα' : '',
			why: named ? 'λόγος' : '',
			members: [
				{ id: 'a1', fit: 0.8, weak: false, pinned: false },
				{ id: 'a2', fit: 0.6, weak: false, pinned: false },
				{ id: 'a3', fit: 0.2, weak: true, pinned: false }
			]
		},
		{
			key: 'b1',
			anchor: 'b1',
			name: '',
			why: '',
			members: [
				{ id: 'b1', fit: 0.9, weak: false, pinned: false },
				{ id: 'b2', fit: 0.5, weak: false, pinned: true }
			]
		}
	]
});

const items = [
	{ id: 'a1', tags: ['exterior'] },
	{ id: 'a2', tags: ['exterior', 'πέτρα'] },
	{ id: 'a3', tags: [] },
	{ id: 'b1', tags: ['μπάνιο'] },
	{ id: 'b2', tags: ['υπνοδωμάτιο'] },
	{ id: 'z', tags: ['exterior'] }
];

describe('conceptView (the map zones of concept groups)', () => {
	it('puts each image in its group, the group key is the zone', () => {
		const v = conceptView(answer(true), items);
		expect(v.zoneOf.get('a2')).toBe('a1');
		expect(v.zoneOf.get('b2')).toBe('b1');
		// An image without a vector yet floats outside the zones.
		expect(v.zoneOf.has('z')).toBe(false);
	});

	it('uses the name when there is one, else the most common tag as a provisional label', () => {
		const v = conceptView(answer(false), items);
		expect(v.label.get('a1')).toBe('exterior');
		expect(v.provisional.has('a1')).toBe(true);
		// A tie between tags: the first in alphabetical order, so the label does not flicker.
		expect(v.label.get('b1')).toBe('μπάνιο');
		const n = conceptView(answer(true), items);
		expect(n.label.get('a1')).toBe('Πέτρα και θάλασσα');
		expect(n.provisional.has('a1')).toBe(false);
		expect(n.why.get('a1')).toBe('λόγος');
	});

	it('marks the weak images and keeps the board order: groups, then best fit first', () => {
		const v = conceptView(answer(true), items);
		expect([...v.weak]).toEqual(['a3']);
		const order = items.map((i) => i.id).sort((x, y) => (v.rank.get(x) ?? 1e9) - (v.rank.get(y) ?? 1e9));
		expect(order).toEqual(['a1', 'a2', 'a3', 'b1', 'b2', 'z']);
	});

	it('counts the groups still waiting for a name', () => {
		expect(conceptView(answer(false), items).unnamed).toBe(2);
		expect(conceptView(answer(true), items).unnamed).toBe(1);
	});

	it('a group whose members have no tag gets no provisional label text', () => {
		const a = answer(false);
		a.groups[0].members = [{ id: 'a3', fit: 1, weak: false, pinned: false }];
		expect(conceptView(a, items).label.get('a1')).toBe('');
	});
});

describe('renamed (which zone labels to animate)', () => {
	it('is the zones whose label changed since the last answer', () => {
		const before = conceptView(answer(false), items);
		const after = conceptView(answer(true), items);
		expect([...renamed(before.label, after.label)]).toEqual(['a1']);
	});

	it('is nothing on the first answer (nothing was there to change)', () => {
		expect(renamed(null, conceptView(answer(true), items).label).size).toBe(0);
	});
});

describe('namingProgress (the bar while the model names the groups)', () => {
	it('moves fast at first, slows down, and never claims to be done', () => {
		expect(namingProgress(0)).toBe(0);
		const a = namingProgress(3000);
		const b = namingProgress(15000);
		const c = namingProgress(120000);
		expect(a).toBeGreaterThan(0.1);
		expect(b).toBeGreaterThan(a);
		expect(c).toBeGreaterThan(b);
		expect(c).toBeLessThan(0.95);
	});
});

describe('clampK', () => {
	it('keeps the number of groups between 2 and half the images, at most 12', () => {
		expect(clampK(8, 57)).toBe(8);
		expect(clampK(20, 57)).toBe(12);
		expect(clampK(8, 10)).toBe(5);
		expect(clampK(1, 57)).toBe(2);
		expect(clampK(Number.NaN, 57)).toBe(6);
	});
});
