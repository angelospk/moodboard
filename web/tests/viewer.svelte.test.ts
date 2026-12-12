import { describe, expect, it } from 'vitest';
import { flushSync } from 'svelte';
import { BoardViewer } from '../src/lib/viewer.svelte';
import { tagStats } from '../src/routes/map/board';
import type { Inspiration } from '../src/lib/types';

const card = (id: string, tags: string[] = []) => ({ id, tags }) as unknown as Inspiration;

/** A viewer over reactive rows, the way both boards use it: zones are the first tag. */
function setup(rows: Inspiration[]) {
	const state = $state({ rows });
	const viewer = new BoardViewer(
		(tag) => (tag === null ? state.rows : state.rows.filter((i) => i.tags.includes(tag))),
		(id) => state.rows.find((i) => i.id === id)?.tags[0]
	);
	return { state, viewer };
}

describe('BoardViewer', () => {
	it('opens on an image limited to its zone', () => {
		const { viewer } = setup([card('a', ['x']), card('b', ['y']), card('c', ['x'])]);
		viewer.open('c');
		expect(viewer.tag).toBe('x');
		expect(viewer.item?.id).toBe('c');
		expect(viewer.list.map((i) => i.id)).toEqual(['a', 'c']);
		expect(viewer.index).toBe(1);
	});

	it('opens an untagged image among every image', () => {
		const { viewer } = setup([card('a'), card('b', ['x'])]);
		viewer.open('a');
		expect(viewer.tag).toBeNull();
		expect(viewer.list.length).toBe(2);
	});

	it('steps inside the list and stops at the ends', () => {
		const { viewer } = setup([card('a', ['x']), card('b', ['x'])]);
		viewer.open('a');
		viewer.step(-1);
		expect(viewer.item?.id).toBe('a');
		viewer.step(1);
		expect(viewer.item?.id).toBe('b');
		viewer.step(1);
		expect(viewer.item?.id).toBe('b');
	});

	it('picks another zone: keeps the image when it belongs, else goes to the first one', () => {
		const { viewer } = setup([card('a', ['x', 'y']), card('b', ['y']), card('c', ['z'])]);
		viewer.open('a');
		viewer.pick('y');
		expect([viewer.tag, viewer.item?.id]).toEqual(['y', 'a']);
		viewer.pick('z');
		expect([viewer.tag, viewer.item?.id]).toEqual(['z', 'c']);
		viewer.pick('none-such');
		expect([viewer.tag, viewer.item?.id]).toEqual(['z', 'c']);
		viewer.pick(null);
		expect([viewer.tag, viewer.item?.id]).toEqual([null, 'c']);
	});

	it('shows a similar image in the zone when it is there, else among every image', () => {
		const { viewer } = setup([card('a', ['x']), card('b', ['x']), card('c', ['y'])]);
		viewer.open('a');
		viewer.show('b');
		expect([viewer.tag, viewer.item?.id]).toEqual(['x', 'b']);
		viewer.show('c');
		expect([viewer.tag, viewer.item?.id]).toEqual([null, 'c']);
		viewer.show('gone');
		expect(viewer.item?.id).toBe('c');
	});

	it('heals when the shown image leaves its zone or the board', () => {
		const { state, viewer } = setup([card('a', ['x']), card('b', ['x'])]);
		viewer.open('a');
		state.rows = [card('a', ['y']), card('b', ['x'])];
		flushSync();
		viewer.heal();
		expect([viewer.tag, viewer.item?.id]).toEqual([null, 'a']);
		state.rows = [card('b', ['x'])];
		flushSync();
		viewer.heal();
		expect(viewer.id).toBeNull();
		expect(viewer.item).toBeNull();
	});

	it('gives the full-screen viewer its navigation', () => {
		const { viewer } = setup([card('a', ['x']), card('b', ['x']), card('c', ['x'])]);
		const urlOf = (i: Inspiration) => `u/${i.id}`;
		viewer.open('a');
		let nav = viewer.nav(urlOf);
		expect(nav.tag).toBe('x');
		expect(nav.position).toEqual({ n: 1, of: 3 });
		expect(nav.onprev).toBeUndefined();
		expect(nav.neighbors).toContain('u/b');
		nav.onnext!();
		nav = viewer.nav(urlOf);
		expect(nav.position).toEqual({ n: 2, of: 3 });
		expect(nav.onprev).toBeTypeOf('function');
		nav.ontag(null);
		expect(viewer.tag).toBeNull();
		nav.onclose();
		expect(viewer.item).toBeNull();
	});
});

describe('tagStats', () => {
	it('counts each tag once per image, most used first, then by name', () => {
		const stats = tagStats([card('a', ['b', 'a', 'a']), card('b', ['b']), card('c', ['c'])]);
		expect(stats).toEqual([
			{ tag: 'b', count: 2 },
			{ tag: 'a', count: 1 },
			{ tag: 'c', count: 1 }
		]);
	});

	it('takes rows with no tags', () => {
		expect(tagStats([{ id: 'a' } as unknown as Inspiration])).toEqual([]);
	});
});
