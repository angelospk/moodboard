import { describe, expect, it } from 'vitest';
import { hiResUrl, thumbUrl, toInspiration, usesWidthParam } from '../src/lib/inspirations';
import { publicImageUrl } from '../src/lib/share';
import { CardWarmer, type ImgLike } from '../src/lib/prefetch';

// The public board images use the same ?w=480|2048|4096 sizes as the private images on the CDN.
const API = 'https://moodboard-api.haroldpoi.dev';
const CDN = 'https://images.haroldpoi.dev';

describe('public image urls', () => {
	it('publicImageUrl asks for 2048 px and carries the version', () => {
		expect(publicImageUrl('p1', 'i1', 'abc123def4567890', API)).toBe(`${API}/api/mb/public/p1/files/i1?w=2048&v=abc123def4567890`);
		expect(publicImageUrl('p1', 'i1', undefined, API)).toBe(`${API}/api/mb/public/p1/files/i1?w=2048`);
		expect(publicImageUrl('p 1', 'i/1', 'v v', API)).toBe(`${API}/api/mb/public/p%201/files/i%2F1?w=2048&v=v%20v`);
	});

	it('thumbUrl and hiResUrl change only ?w= and keep the version', () => {
		const url = publicImageUrl('p1', 'i1', 'abc123def4567890', API);
		expect(thumbUrl(url, CDN)).toBe(`${API}/api/mb/public/p1/files/i1?w=480&v=abc123def4567890`);
		expect(hiResUrl(url, CDN)).toBe(`${API}/api/mb/public/p1/files/i1?w=4096&v=abc123def4567890`);
		// The same without a CDN (local dev): the public route still takes ?w=.
		expect(thumbUrl(url, '')).toBe(`${API}/api/mb/public/p1/files/i1?w=480&v=abc123def4567890`);
	});

	it('matches the early thumbnails app.html starts for a public board', () => {
		const i = { id: 'i1', ver: 'abc123def4567890' };
		const pu = `${API}/api/mb/public/p1`;
		const early = pu + '/files/' + encodeURIComponent(i.id) + '?w=480' + (i.ver ? '&v=' + encodeURIComponent(i.ver) : '');
		expect(thumbUrl(publicImageUrl('p1', i.id, i.ver, API), CDN)).toBe(early);
	});

	it('usesWidthParam: the CDN and the public route, not the API files route', () => {
		expect(usesWidthParam(`${CDN}/mbinspirations/r/a.png?w=2048`, CDN)).toBe(true);
		expect(usesWidthParam(`${API}/api/mb/public/p1/files/i1?w=2048`, CDN)).toBe(true);
		expect(usesWidthParam(`${API}/api/mb/public/p1/files/i1`, '')).toBe(true);
		expect(usesWidthParam(`${API}/api/files/c/r/a.png?token=t`, CDN)).toBe(false);
		expect(usesWidthParam(`${API}/api/mb/public/p1`, CDN)).toBe(false);
		expect(usesWidthParam(`${CDN}/mbinspirations/r/a.png`, '')).toBe(false);
	});

	it('the API files route keeps its own thumbnail query', () => {
		expect(thumbUrl(`${API}/api/files/c/r/a.png?token=t`, CDN)).toBe(`${API}/api/files/c/r/a.png?token=t&thumb=480x0`);
		expect(hiResUrl(`${API}/api/files/c/r/a.png?token=t&thumb=480x0`, CDN)).toBe(`${API}/api/files/c/r/a.png?token=t`);
	});
});

describe('toInspiration ver', () => {
	const base = { id: 'i1', image: 'a.png', created_at: '', updated_at: '' };
	it('keeps the version only when the server sends one', () => {
		expect(toInspiration({ ...base, ver: 'abc123def4567890' } as never).ver).toBe('abc123def4567890');
		expect('ver' in toInspiration(base as never)).toBe(false);
		expect('ver' in toInspiration({ ...base, ver: '' } as never)).toBe(false);
	});
});

describe('CardWarmer', () => {
	const fake = () => {
		const made: ImgLike[] = [];
		const make = () => {
			const img: ImgLike = { src: '', onload: null, onerror: null };
			made.push(img);
			return img;
		};
		return { made, make };
	};

	it('warms one url with high priority and async decoding', () => {
		const f = fake();
		const w = new CardWarmer(f.make, () => false);
		w.warm('https://x/a?w=2048');
		expect(f.made).toHaveLength(1);
		expect(f.made[0]).toMatchObject({ src: 'https://x/a?w=2048', decoding: 'async', fetchPriority: 'high' });
	});

	it('skips the url it already warms, and empty urls', () => {
		const f = fake();
		const w = new CardWarmer(f.make, () => false);
		w.warm('https://x/a');
		w.warm('https://x/a');
		w.warm(null);
		w.warm('');
		expect(f.made).toHaveLength(1);
		w.warm('https://x/b');
		expect(f.made.map((i) => i.src)).toEqual(['https://x/a', 'https://x/b']);
	});

	it('does nothing with Save-Data on', () => {
		const f = fake();
		new CardWarmer(f.make, () => true).warm('https://x/a');
		expect(f.made).toHaveLength(0);
	});

	it('stop aborts the download and forgets it', () => {
		const f = fake();
		const w = new CardWarmer(f.make, () => false);
		w.warm('https://x/a');
		w.stop();
		expect(f.made[0].src).toBe('');
		w.warm('https://x/a'); // starts again after stop
		expect(f.made).toHaveLength(2);
	});
});
