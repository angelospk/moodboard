import { describe, expect, it } from 'vitest';
import {
	canName,
	groupWriter,
	clampK,
	conceptChips,
	conceptKeyOf,
	conceptView,
	namingProgress,
	renamed,
	stableOrder,
	REVIEW,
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

	it('puts the weak images in one «Για έλεγχο» zone after the groups, and remembers their group', () => {
		const v = conceptView(answer(true), items, 'Για έλεγχο');
		expect([...v.weak]).toEqual(['a3']);
		expect(v.zoneOf.get('a3')).toBe(REVIEW);
		expect(v.label.get(REVIEW)).toBe('Για έλεγχο');
		expect(v.provisional.has(REVIEW)).toBe(false);
		// The group the image came from (the panel offers «Ταιριάζει» there), also for a strong image.
		expect(v.groupOf.get('a3')).toBe('a1');
		expect(v.groupOf.get('b2')).toBe('b1');
		const order = items.map((i) => i.id).sort((x, y) => (v.rank.get(x) ?? 1e9) - (v.rank.get(y) ?? 1e9));
		expect(order).toEqual(['a1', 'a2', 'b1', 'b2', 'a3', 'z']);
	});

	it('has no review zone when no image is weak', () => {
		const a = answer(true);
		a.groups[0].members = a.groups[0].members.filter((m) => !m.weak);
		const v = conceptView(a, items, 'Για έλεγχο');
		expect(v.label.has(REVIEW)).toBe(false);
	});

	it('a weak image does not give its tags to the provisional label', () => {
		const a = answer(false);
		a.groups[1].members.push({ id: 'w1', fit: 0.1, weak: true, pinned: false }, { id: 'w2', fit: 0.1, weak: true, pinned: false });
		const v = conceptView(a, [...items, { id: 'w1', tags: ['σκάλα'] }, { id: 'w2', tags: ['σκάλα'] }]);
		expect(v.label.get('b1')).toBe('μπάνιο');
	});

	it('counts the groups still waiting for a name', () => {
		expect(conceptView(answer(false), items).unnamed).toBe(2);
		expect(conceptView(answer(true), items).unnamed).toBe(1);
	});

	it('a group with only weak images is not waiting for a name (it shows no zone)', () => {
		const a = answer(true);
		a.groups[1].members = a.groups[1].members.map((m) => ({ ...m, weak: true }));
		expect(conceptView(a, items).unnamed).toBe(0);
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
		expect(conceptChips(a, v, new Set(['a1', 'a2', 'b1', 'b2']))).toEqual([
			{ tag: 'a1', label: 'Πέτρα και θάλασσα', count: 2 },
			{ tag: 'b1', label: 'ξύλο', count: 2 }
		]);
	});
	it('ends with the review chip when a weak image is in view', () => {
		const a = answer(true);
		const v = conceptView(a, items, 'Για έλεγχο');
		expect(conceptChips(a, v, new Set(['a1', 'a3', 'b1']))).toEqual([
			{ tag: 'a1', label: 'Πέτρα και θάλασσα', count: 1 },
			{ tag: 'b1', label: 'μπάνιο', count: 1 },
			{ tag: REVIEW, label: 'Για έλεγχο', count: 1 }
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

describe('canName (the «Ονόμασε» button: naming runs only when the user asks)', () => {
	it('is offered when the server can name and a group has no name', () => {
		const a = answer(false);
		expect(canName(a, conceptView(a, items))).toBe(true);
	});
	it('is not offered when every group has a name, or without AI', () => {
		const named = answer(true);
		named.groups[1].name = 'Μπάνια';
		expect(canName(named, conceptView(named, items))).toBe(false);
		const noAi = { ...answer(false), ai: false };
		expect(canName(noAi, conceptView(noAi, items))).toBe(false);
	});
});


describe('group writes', () => {
	it('orders mark, fit and undo, ignoring superseded completions', async () => {
		const calls: string[] = [];
		const release: (() => void)[] = [];
		const write = groupWriter(async (id, anchor) => {
			calls.push(`${id}:${anchor}`);
			await new Promise<void>((resolve) => release.push(resolve));
		});
		const mark = write('a', 'a');
		const fit = write('a', 'b');
		const undo = write('a', '');
		await Promise.resolve(); await Promise.resolve();
		expect(calls).toEqual(['a:a']);
		release.shift()!();
		expect(await mark).toBe(false);
		await Promise.resolve(); await Promise.resolve();
		expect(calls).toEqual(['a:a', 'a:b']);
		release.shift()!();
		expect(await fit).toBe(false);
		await Promise.resolve(); await Promise.resolve();
		release.shift()!();
		expect(await undo).toBe(true);
		expect(calls).toEqual(['a:a', 'a:b', 'a:']);
	});
	it('continues after a superseded failure and reports the latest failure', async () => {
		const write = groupWriter(async () => { throw new Error('offline'); });
		const first = write('a', 'a');
		const last = write('a', 'b');
		expect(await first).toBe(false);
		await expect(last).rejects.toThrow('offline');
	});
});


it('keeps the confirmed mark if a queued fit fails, so later undo restores it', async () => {
	let confirmed = '';
	let release!: () => void;
	const write = groupWriter(async (_id, anchor) => {
		if (anchor === 'bad') throw new Error('failed fit');
		if (anchor === 'self') await new Promise<void>((resolve) => { release = resolve; });
		confirmed = anchor;
	});
	const mark = write('a', 'self');
	const fit = write('a', 'bad');
	await Promise.resolve(); await Promise.resolve();
	release();
	expect(await mark).toBe(false);
	await expect(fit).rejects.toThrow('failed fit');
	expect(confirmed).toBe('self');
	const previous = confirmed;
	await write('a', 'other');
	const undo = write('a', previous);
	await Promise.resolve(); await Promise.resolve();
	release();
	await undo;
	expect(confirmed).toBe('self');
});
