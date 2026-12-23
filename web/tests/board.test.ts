import { describe, expect, it } from 'vitest';
import { ZONE_GAP, HiLRU, boundsEqual, carryPlaces, scopeCounts, fitView, gapBetween, layoutTargets, quantizeVisBounds, resultIds, sameLayout, separateFrom, viewerList, zoneBox, type CardNode, type Rect } from '../src/routes/map/board';
import type { Inspiration } from '../src/lib/types';

const overlaps = (a: Rect, b: Rect, gap = ZONE_GAP) =>
	a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;
const moved = (r: Rect, d: { dx: number; dy: number }): Rect => ({ ...r, x: r.x + d.dx, y: r.y + d.dy });

describe('separateFrom', () => {
	it('does not move a box that keeps the gap from the others', () => {
		const box = { x: 0, y: 0, w: 100, h: 100 };
		expect(separateFrom(box, [{ x: 100 + ZONE_GAP, y: 0, w: 100, h: 100 }])).toEqual({ dx: 0, dy: 0 });
		expect(separateFrom(box, [])).toEqual({ dx: 0, dy: 0 });
	});

	it('pushes out along the shortest way', () => {
		const other = { x: 0, y: 0, w: 200, h: 200 };
		// Overlaps the right edge of `other` by 20px: moving right is the shortest way.
		const box = { x: 180, y: 0, w: 100, h: 200 };
		const d = separateFrom(box, [other]);
		expect(d.dy).toBe(0);
		expect(d.dx).toBe(20 + ZONE_GAP);
		expect(overlaps(moved(box, d), other)).toBe(false);
	});

	it('does not push into a third box when another way is free', () => {
		const a = { x: 0, y: 0, w: 200, h: 200 };
		// `c` sits right where the shortest way (right) would land.
		const c = { x: 200 + ZONE_GAP, y: 0, w: 200, h: 200 };
		const box = { x: 180, y: 10, w: 100, h: 180 };
		const d = separateFrom(box, [a, c]);
		const out = moved(box, d);
		expect(overlaps(out, a)).toBe(false);
		expect(overlaps(out, c)).toBe(false);
	});

	it('never returns a position that still overlaps when the ways are blocked', () => {
		// A box in a cage of obstacles: every shortest way lands on another obstacle.
		const box = { x: 90, y: 40, w: 20, h: 20 };
		const others = [
			{ x: 0, y: -100, w: 100, h: 300 },
			{ x: 110, y: -100, w: 100, h: 300 },
			{ x: -100, y: -100, w: 100, h: 300 },
			{ x: 210, y: -100, w: 100, h: 300 },
			{ x: -100, y: -200, w: 410, h: 100 },
			{ x: -100, y: 200, w: 410, h: 100 }
		];
		const out = moved(box, separateFrom(box, others));
		for (const o of others) expect(overlaps(out, o)).toBe(false);
	});

	it('handles a box fully inside another', () => {
		const other = { x: 0, y: 0, w: 400, h: 400 };
		const box = { x: 150, y: 150, w: 100, h: 100 };
		const d = separateFrom(box, [other]);
		expect(overlaps(moved(box, d), other)).toBe(false);
	});
});

describe('layoutTargets with a zone the user moved', () => {
	const node = (id: string, zone: string, x: number, y: number, pinned: boolean): CardNode =>
		({ id, zone, item: {} as CardNode['item'], w: 100, h: 80, x, y, fx: pinned ? x : null, fy: pinned ? y : null }) as CardNode;

	it('keeps free zones off a fully pinned zone', () => {
		// Pinned zone "a" sits where the free layout would start (the origin).
		const a = [node('i:1', 'a', -60, 0, true), node('i:2', 'a', 60, 0, true)];
		const b = [node('i:3', 'b', 0, 0, false), node('i:4', 'b', 0, 0, false), node('i:5', 'b', 0, 0, false)];
		const targets = layoutTargets(
			[
				{ key: 'a', nodes: a },
				{ key: 'b', nodes: b }
			],
			1.6
		);
		const placed = b.map((n) => ({ ...n, x: targets.get(n.id)!.x, y: targets.get(n.id)!.y }));
		const boxA = zoneBox(a)!;
		const boxB = zoneBox(placed)!;
		expect(overlaps(boxA, boxB, 0)).toBe(false);
	});

	it('keeps the free cards of a mostly pinned zone off another pinned zone', () => {
		const a = [node('i:1', 'a', 0, 100, true)];
		const b = [node('i:2', 'b', 0, 0, true), node('i:3', 'b', 0, 0, false)];
		const targets = layoutTargets(
			[
				{ key: 'a', nodes: a },
				{ key: 'b', nodes: b }
			],
			1.6
		);
		const free = { ...b[1], x: targets.get('i:3')!.x, y: targets.get('i:3')!.y };
		const box = { x: free.x! - free.w / 2, y: free.y! - free.h / 2, w: free.w, h: free.h };
		expect(overlaps(box, zoneBox(a)!, 0)).toBe(false);
	});
});

describe('layoutTargets with kept zone places (concept groups)', () => {
	const free = (id: string, zone: string): CardNode =>
		({ id, zone, item: {} as CardNode['item'], w: 100, h: 80, x: 0, y: 0, fx: null, fy: null }) as CardNode;
	const group = (key: string, n: number) => ({ key, nodes: Array.from({ length: n }, (_, i) => free(`i:${key}${i}`, key)) });
	const topLeft = (t: Map<string, { x: number; y: number }>, key: string, n: number) => {
		const pts = Array.from({ length: n }, (_, i) => t.get(`i:${key}${i}`)!);
		return { x: Math.min(...pts.map((p) => p.x)), y: Math.min(...pts.map((p) => p.y)) };
	};

	it('puts a zone back where it was when a group grows or shrinks by one', () => {
		const origins = new Map<string, { x: number; y: number }>();
		const before = layoutTargets([group('a', 7), group('b', 6), group('c', 5), group('d', 4), group('e', 2)], 1.6, origins);
		// One image moved from «a» to «c».
		const after = layoutTargets([group('a', 6), group('b', 6), group('c', 6), group('d', 4), group('e', 2)], 1.6, origins);
		for (const [k, n] of [['b', 6], ['d', 4], ['e', 2]] as const) expect(topLeft(after, k, n)).toEqual(topLeft(before, k, n));
		expect(topLeft(after, 'a', 6)).toEqual(topLeft(before, 'a', 7));
	});

	it('moves a kept zone off a neighbour that grew over it (bigger cards)', () => {
		const origins = new Map<string, { x: number; y: number }>();
		layoutTargets([group('a', 1), group('b', 1)], 1.6, origins);
		const big = (key: string) => ({ key, nodes: [{ ...free(`i:${key}0`, key), w: 520, h: 400 }] });
		const t = layoutTargets([big('a'), big('b')], 1.6, origins);
		const box = (k: string) => ({ x: t.get(`i:${k}0`)!.x - 260, y: t.get(`i:${k}0`)!.y - 200, w: 520, h: 400 });
		expect(overlaps(box('a'), box('b'), 0)).toBe(false);
	});

	it('lays out afresh when most zones are new (another number of groups)', () => {
		const origins = new Map<string, { x: number; y: number }>();
		layoutTargets([group('a', 4), group('b', 4)], 1.6, origins);
		const fresh = layoutTargets([group('x', 4), group('y', 4), group('a', 4)], 1.6, new Map());
		const kept = layoutTargets([group('x', 4), group('y', 4), group('a', 4)], 1.6, origins);
		expect(kept).toEqual(fresh);
	});
});

describe('carryPlaces (a group whose anchor moved away keeps its zone place)', () => {
	it('gives the new key the place of the vanished zone most of its images came from', () => {
		const places = new Map([
			['a', { x: 1, y: 2 }],
			['b', { x: 3, y: 4 }]
		]);
		const before = new Map([
			['a', 'a'],
			['a2', 'a'],
			['a3', 'a'],
			['b', 'b']
		]);
		carryPlaces(places, before, [
			{ id: 'a', zone: 'b' },
			{ id: 'a2', zone: 'a2' },
			{ id: 'a3', zone: 'a2' },
			{ id: 'b', zone: 'b' }
		]);
		expect([...places]).toEqual([
			['b', { x: 3, y: 4 }],
			['a2', { x: 1, y: 2 }]
		]);
	});
	it('leaves a zone that still exists and a new zone with no clear source alone', () => {
		const places = new Map([['a', { x: 1, y: 2 }]]);
		carryPlaces(places, new Map([['a', 'a'], ['x', 'a']]), [
			{ id: 'a', zone: 'a' },
			{ id: 'x', zone: 'n' }
		]);
		expect([...places]).toEqual([['a', { x: 1, y: 2 }]]);
	});
});

describe('viewerList', () => {
	const it3 = (id: string, tags: string[]) => ({ id, tags }) as unknown as Inspiration;
	const all = [it3('1', ['entry', 'wood']), it3('2', ['wood']), it3('3', []), it3('4', ['x', 'entry'])];

	it('keeps every image that has the tag, first or not, in board order', () => {
		expect(viewerList(all, 'entry').map((i) => i.id)).toEqual(['1', '4']);
	});

	it('null means every image', () => {
		expect(viewerList(all, null)).toBe(all);
	});
});

describe('sameLayout', () => {
	const row = (id: string, tags: string[]) => ({ id, tags }) as unknown as Inspiration;
	const old = new Map([
		['i:1', { zone: 'a' }],
		['i:2', { zone: null }]
	]) as unknown as Map<string, CardNode>;

	it('is true when only row fields change', () => {
		expect(sameLayout(old, [row('1', ['a', 'b']), row('2', [])])).toBe(true);
	});

	it('is false when a card changes zone, appears or goes', () => {
		expect(sameLayout(old, [row('1', ['b', 'a']), row('2', [])])).toBe(false);
		expect(sameLayout(old, [row('1', ['a'])])).toBe(false);
		expect(sameLayout(old, [row('1', ['a']), row('3', [])])).toBe(false);
	});
});

describe('layoutTargets keeps its structure when notes change card heights', () => {
	// baseH = the picture part of a card; h = picture plus the notes under it.
	const card = (i: number, zone: string | null, baseH: number, extra: number): CardNode =>
		({ id: `i:${i}`, zone, item: {} as CardNode['item'], w: 100, h: baseH + extra, baseH, x: 0, y: 0, fx: null, fy: null }) as CardNode;
	const bases = [80, 140, 60, 120, 90, 70, 150, 100, 110];
	const extras = [0, 60, 20, 0, 40, 10, 0, 30, 25];
	const zoneOf = (i: number) => (i < 5 ? 'a' : i < 8 ? 'b' : null);
	const groups = (cards: CardNode[]) => {
		const by = new Map<string, CardNode[]>();
		for (const c of cards) {
			const k = c.zone ?? '\u0000none';
			by.set(k, [...(by.get(k) ?? []), c]);
		}
		return [...by].map(([key, nodes]) => ({ key, nodes }));
	};
	const off = layoutTargets(groups(bases.map((b, i) => card(i, zoneOf(i), b, 0))), 1.6);
	const on = layoutTargets(groups(bases.map((b, i) => card(i, zoneOf(i), b, extras[i]))), 1.6);

	it('every card keeps its x (its column and its zone)', () => {
		for (const [id, p] of off) expect(on.get(id)!.x).toBeCloseTo(p.x, 6);
	});

	it('notes only push cards down, never up', () => {
		for (const [id, p] of off) expect(on.get(id)!.y).toBeGreaterThanOrEqual(p.y - 1e-6);
	});

	it('the first card of the board does not move', () => {
		expect(on.get('i:0')!.y).toBeCloseTo(off.get('i:0')!.y, 6);
	});
});

describe('gapBetween', () => {
	const n = (zone: string | null) => ({ zone }) as CardNode;
	it('keeps untagged cards as far from a zone as two zones are from each other', () => {
		expect(gapBetween(n(null), n('a'))).toEqual(gapBetween(n('b'), n('a')));
		expect(gapBetween(n('a'), n(null))).toEqual(gapBetween(n('a'), n('b')));
	});
});

describe('fitView', () => {
	const opts = { minK: 0.6, maxK: 1.25, margin: 48, top: 8 };
	it('centres a board that fits', () => {
		const v = fitView({ minX: -100, minY: -50, maxX: 100, maxY: 50 }, 1000, 800, opts);
		expect(v.k).toBe(1.25);
		expect(v.x).toBeCloseTo(500, 6);
		expect(v.y).toBeCloseTo(400 + 8, 6);
	});
	it('starts at the top of a board taller than the screen', () => {
		const v = fitView({ minX: -100, minY: -2000, maxX: 100, maxY: 2000 }, 1000, 800, opts);
		expect(v.k).toBe(0.6);
		expect(v.y + -2000 * v.k).toBeCloseTo(opts.margin, 6);
		expect(v.x).toBeCloseTo(500, 6);
	});
	it('starts at the left of a board wider than the screen', () => {
		const v = fitView({ minX: -3000, minY: -10, maxX: 3000, maxY: 10 }, 400, 800, { ...opts, margin: 16 });
		expect(v.x + -3000 * v.k).toBeCloseTo(16, 6);
	});
});

describe('resultIds (what a search and a highlighted tag leave, in stepping order)', () => {
	const row = (id: string, tags: string[] = []) => ({ id, tags }) as unknown as Inspiration;
	const view = [row('a', ['wood']), row('b', ['stone']), row('c', ['wood', 'light']), row('d')];

	it('is null when nothing narrows the view', () => {
		expect(resultIds(view, { matches: null, ranked: null, tag: null })).toBeNull();
	});

	it('keeps board order for a text search', () => {
		expect(resultIds(view, { matches: new Set(['c', 'a']), ranked: null, tag: null })).toEqual(['a', 'c']);
	});

	it('keeps the best-first order of a search by meaning, only for images in view', () => {
		expect(resultIds(view, { matches: new Set(['c', 'a']), ranked: ['x', 'c', 'a'], tag: null })).toEqual(['c', 'a']);
	});

	it('combines a search with a highlighted tag (any tag of the image)', () => {
		expect(resultIds(view, { matches: new Set(['a', 'b', 'c']), ranked: null, tag: 'wood' })).toEqual(['a', 'c']);
		expect(resultIds(view, { matches: null, ranked: null, tag: 'light' })).toEqual(['c']);
	});

	it('an empty answer is an empty list, not null', () => {
		expect(resultIds(view, { matches: new Set(), ranked: null, tag: null })).toEqual([]);
	});
});

describe('scopeCounts', () => {
	const rows = (...ids: (string | null)[]) => ids.map((project_id) => ({ project_id }));

	it("counts every loaded row in the 'all' scope ('' = inbox)", () => {
		expect(scopeCounts('all', { p1: 9 }, rows('p1', 'p1', null, 'p2'))).toEqual({ p1: 2, '': 1, p2: 1 });
	});

	it('takes the server counts and the exact count of the loaded project', () => {
		// p1 is on screen: a row was added since the server counted; a live row of p2 is not counted twice.
		expect(scopeCounts('p1', { p1: 2, p2: 5, '': 1 }, rows('p1', 'p1', 'p1', 'p2'))).toEqual({ p1: 3, p2: 5, '': 1 });
	});

	it("puts the inbox count under '' in the 'none' scope", () => {
		expect(scopeCounts('none', { '': 4, p1: 1 }, rows(null))).toEqual({ '': 1, p1: 1 });
	});

	it('gives 0 for a loaded project whose rows are all gone', () => {
		expect(scopeCounts('p1', { p1: 2 }, [])).toEqual({ p1: 0 });
	});
});

describe('HiLRU', () => {
	it('evicts the least-recently-used ID when capacity is exceeded', () => {
		const lru = new HiLRU(3);
		expect(lru.touch('a')).toBe(true);
		expect(lru.touch('b')).toBe(true);
		expect(lru.touch('c')).toBe(true);
		expect(lru.size).toBe(3);
		// Touching an existing key promotes it without reporting membership change.
		expect(lru.touch('a')).toBe(false);
		// Adding 'd' evicts 'b' (the oldest unused).
		expect(lru.touch('d')).toBe(true);
		expect(lru.size).toBe(3);
		expect(lru.has('b')).toBe(false);
		expect(lru.has('a')).toBe(true);
		expect(lru.has('c')).toBe(true);
		expect(lru.has('d')).toBe(true);
		expect(lru.clear()).toBe(true);
		expect(lru.size).toBe(0);
		expect(lru.clear()).toBe(false);
	});
});

describe('quantizeVisBounds', () => {
	it('snaps bounds outward to size/2 steps so tiny pans inside a bucket reuse identical bounds', () => {
		const a = quantizeVisBounds({ x: -50, y: -50, k: 1 }, 1000, 800, 200);
		const b = quantizeVisBounds({ x: -40, y: -45, k: 1 }, 1000, 800, 200);
		expect(boundsEqual(a, b)).toBe(true);
		const c = quantizeVisBounds({ x: -500, y: -50, k: 1 }, 1000, 800, 200);
		expect(boundsEqual(a, c)).toBe(false);
		expect(c.x0).toBeGreaterThan(a.x0);
		expect(c.x1).toBeGreaterThan(a.x1);
	});
});
