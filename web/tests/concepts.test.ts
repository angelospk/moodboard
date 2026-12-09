import { describe, expect, it } from 'vitest';
import {
	clampK,
	conceptChips,
	conceptKeyOf,
	conceptView,
	namingProgress,
	renamed,
	stableOrder,
	waitsForVectors,
	type ConceptsAnswer
} from '../src/lib/concepts';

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

describe('conceptChips (the chip row in concept mode)', () => {
	it('is one chip per group in group order, with its label and the images in view', () => {
		const a = answer(true);
		const v = conceptView(a, [{ id: 'b1', tags: ['ξύλο'] }]);
		expect(conceptChips(a, v, new Set(['a1', 'a3', 'b1', 'b2']))).toEqual([
			{ tag: 'a1', label: 'Πέτρα και θάλασσα', count: 2 },
			{ tag: 'b1', label: 'ξύλο', count: 2 }
		]);
	});
	it('leaves out a group with no image in view', () => {
		const a = answer(true);
		expect(conceptChips(a, conceptView(a, []), new Set(['b2'])).map((c) => c.tag)).toEqual(['b1']);
	});
});

describe('stableOrder (zones keep their place when groups change)', () => {
	const g = (key: string, ids: string[]) => ({ key, ids });
	it('keeps the known keys where they were and adds new ones after them', () => {
		expect(stableOrder(['b', 'a', 'c'], new Map(), [g('a', []), g('d', []), g('b', [])])).toEqual(['b', 'a', 'd']);
	});
	it('is the new order when nothing was known', () => {
		expect(stableOrder([], new Map(), [g('x', []), g('y', [])])).toEqual(['x', 'y']);
	});
	it('gives a group whose anchor moved away the place of the group it mostly is', () => {
		const prev = new Map([
			['a', ['a', 'a2', 'a3']],
			['b', ['b', 'b2']]
		]);
		// The anchor «a» was moved to «b»; the rest of its group now has «a2» as its key.
		expect(stableOrder(['a', 'b'], prev, [g('b', ['b', 'b2', 'a']), g('a2', ['a2', 'a3'])])).toEqual(['a2', 'b']);
	});
});

describe('conceptKeyOf (when to ask for the groups again)', () => {
	const base = [
		{ id: 'a', group_with: '', crop: null, note: 'x' },
		{ id: 'b', group_with: '', crop: null, note: 'y' }
	];
	it('changes with a crop or a move made anywhere, not with a note', () => {
		const k = conceptKeyOf(base);
		expect(conceptKeyOf([{ ...base[0], note: 'other' }, base[1]])).toBe(k);
		expect(conceptKeyOf([{ ...base[0], crop: { x: 0, y: 0, w: 0.5, h: 1 } }, base[1]])).not.toBe(k);
		expect(conceptKeyOf([{ ...base[0], group_with: 'b' }, base[1]])).not.toBe(k);
		expect(conceptKeyOf([base[0]])).not.toBe(k);
	});
});

describe('waitsForVectors (ask again a little later)', () => {
	it('is true while an image has no vector or an old one', () => {
		expect(waitsForVectors({ ...answer(true), unplaced: [], pending: [] })).toBe(false);
		expect(waitsForVectors({ ...answer(true), unplaced: ['z'], pending: [] })).toBe(true);
		expect(waitsForVectors({ ...answer(true), unplaced: [], pending: ['a1'] })).toBe(true);
		expect(waitsForVectors({ ...answer(true), unplaced: [] })).toBe(false);
	});
});
