import { describe, expect, it } from 'vitest';
import { handle, TTL, VERSIONED_STALE, VERSIONED_TTL } from '../src/index.js';

// Image URLs from the board JSON carry ?v=<ver>: a fresh cached copy answers with no origin call.
const ORIGIN = 'https://moodboard-api.haroldpoi.dev';
const IMAGES = 'https://images.haroldpoi.dev';
const FILE = `${ORIGIN}/api/mb/public/proj1/files/ins1`;
const ENV = { ORIGIN, IMAGES, RESOLVE_SECRET: 's3cret' };
const KEY = 'mbinspirations/ins1/crops_image_ab12.png/0123abcd_image_ab12.png';
const THUMB = 'mbinspirations/ins1/thumbs_image_ab12.png/480x0_image_ab12.png';
const V1 = '0123456789abcdef';
const V2 = 'fedcba9876543210';

function fakeCache() {
	const m = new Map();
	return {
		m,
		match: async (req) => m.get(req.url)?.clone(),
		put: async (req, res) => void m.set(req.url, res.clone()),
		delete: async (req) => m.delete(req.url)
	};
}
const ctx = () => {
	const jobs = [];
	return { jobs, waitUntil: (p) => void jobs.push(p), done: () => Promise.all(jobs) };
};
const resolved = (ver = V1, key = KEY, thumb = THUMB) =>
	new Response(JSON.stringify({ key, thumb, ver }), { status: 200, headers: { 'content-type': 'application/json' } });
const resized = (body = 'RESIZED', type = 'image/avif') =>
	new Response(body, { status: 200, headers: { 'content-type': type, 'cf-resized': 'internal=ok/h' } });

/** The board resolver (GET .../{project}/src) answers what the per-image one would, keyed by image id. */
const BOARD_SRC = `${ORIGIN}/api/mb/public/proj1/src`;
async function boardFrom(src) {
	const r = src();
	if (!r.ok) return r;
	return new Response(JSON.stringify({ ins1: await r.json() }), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** A network whose answers can change between requests: src (resolver), board (board resolver), r2
 *  (bucket), origin (old path). */
function net() {
	const state = { src: () => resolved(), board: () => boardFrom(state.src), r2: () => resized(), origin: () => resized() };
	const calls = [];
	const clock = { t: 1_000_000 };
	const fetch = async (input, init) => {
		const url = String(input?.url ?? input);
		calls.push({ url, init });
		if (url.startsWith(IMAGES)) return state.r2();
		if (url === BOARD_SRC) return state.board();
		if (url.endsWith('/src')) return state.src();
		return state.origin();
	};
	return { state, calls, clock, deps: { fetch, cache: fakeCache(), now: () => clock.t } };
}
const AVIF = { accept: 'image/avif,image/webp,*/*' };
const get = (url, headers = AVIF) => new Request(url, { headers });
const run = async (url, n, headers) => {
	const c = ctx();
	const res = await handle(get(url, headers), ENV, c, n.deps);
	const text = await res.clone().text();
	await c.done();
	return { res, text };
};
const srcCalls = (n) => n.calls.filter((c) => c.url.endsWith('/src')).length;

describe('guest images use the shared ?w= sizes', () => {
	it('resizes ?w=480|2048|4096 with the shared qualities and AVIF', async () => {
		for (const [w, q, src] of [
			[480, 75, THUMB],
			[2048, 82, KEY],
			[4096, 85, KEY]
		]) {
			const n = net();
			await run(`${FILE}?w=${w}&v=${V1}`, n);
			const bucket = n.calls.find((c) => c.url.startsWith(IMAGES));
			expect(bucket.url).toBe(`${IMAGES}/${src}`);
			expect(bucket.init.cf.image).toEqual({ width: w, fit: 'scale-down', format: 'avif', quality: q, metadata: 'none' });
		}
	});

	it('passes an unknown ?w= to the origin unchanged', async () => {
		const n = net();
		await run(`${FILE}?w=1600`, n);
		expect(n.calls).toHaveLength(1);
		expect(n.calls[0].url).toBe(`${FILE}?w=1600`);
		expect(n.calls[0].init?.cf?.image).toBeUndefined();
	});
});

describe('a versioned URL (?v=) skips the origin on a warm cache', () => {
	const URL1 = `${FILE}?w=2048&v=${V1}`;

	it('answers a fresh copy with no call to the origin at all', async () => {
		const n = net();
		await run(URL1, n);
		expect(srcCalls(n)).toBe(1);
		n.calls.length = 0;
		const again = await run(URL1, n);
		expect(again.text).toBe('RESIZED');
		expect(again.res.headers.get('cache-control')).toBe(`private, max-age=${VERSIONED_TTL}`);
		expect(again.res.headers.get('x-cache')).toBe('HIT');
		expect(n.calls).toHaveLength(0); // no /src, no bucket, no origin
	});

	it('stores a miss under the version the origin confirmed, keyed on size and format', async () => {
		const n = net();
		await run(URL1, n);
		expect([...n.deps.cache.m.keys()]).toEqual([`${FILE}?w=2048&ver=${V1}&f=avif`]);
	});

	it('serves a stale or forged ?v= the current picture and never stores it', async () => {
		const n = net();
		n.state.src = () => resolved(V2, '', ''); // the owner cropped it since: current version V2
		n.state.origin = () => resized('CROPPED');
		for (const v of [V1, 'abcdefgh12345678']) {
			const { text } = await run(`${FILE}?w=2048&v=${v}`, n);
			expect(text).toBe('CROPPED');
		}
		expect(n.deps.cache.m.size).toBe(0);
		// The next request is resolved again (from the board answer): nothing was kept under the wrong version.
		const next = await run(URL1, n);
		expect(next.text).toBe('CROPPED');
		expect(n.deps.cache.m.size).toBe(0);
	});

	it('never caches when the version cannot be confirmed (private board, no secret)', async () => {
		const n = net();
		n.state.src = () => new Response('{}', { status: 404 });
		n.state.origin = () => new Response('{}', { status: 404 });
		const { res } = await run(URL1, n);
		expect(res.status).toBe(404);
		expect(n.deps.cache.m.size).toBe(0);
	});

	it('uses the old path (version first) for a malformed ?v=', async () => {
		for (const v of ['short', 'x'.repeat(65), 'bad-ver!!']) {
			const n = net();
			await run(`${FILE}?w=2048&v=${encodeURIComponent(v)}`, n);
			expect(n.calls[0].url).toBe(`${FILE}/src`);
			expect([...n.deps.cache.m.keys()]).toEqual([`${FILE}?w=2048&ver=${V1}&f=avif`]);
		}
	});

	it('an old URL with no ?v= still asks the version first, then reads the same cache entry', async () => {
		const n = net();
		await run(URL1, n);
		n.calls.length = 0;
		const { text } = await run(FILE, n); // legacy: no ?w=, no ?v= (2048)
		expect(text).toBe('RESIZED');
		expect(n.calls.map((c) => c.url)).toEqual([`${FILE}/src`]); // the copy came from the cache
	});
});

describe('stale versioned copies', () => {
	const URL1 = `${FILE}?w=2048&v=${V1}`;

	it('serves a stale copy once and deletes it when the origin names a new version (recropped)', async () => {
		const n = net();
		await run(URL1, n);
		n.clock.t += (VERSIONED_TTL + 60) * 1000; // past VERSIONED_TTL, inside VERSIONED_STALE
		n.state.src = () => resolved(V2, '', '');
		n.calls.length = 0;
		const stale = await run(URL1, n);
		expect(stale.text).toBe('RESIZED');
		expect(stale.res.headers.get('cache-control')).toBe('private, max-age=0');
		expect(srcCalls(n)).toBe(1); // the background check
		expect(n.calls.some((c) => c.url.startsWith(IMAGES))).toBe(false); // no render for a dead version
		expect(n.deps.cache.m.size).toBe(0);
	});

	it('serves a stale copy once and deletes it when the board went private', async () => {
		const n = net();
		await run(URL1, n);
		n.clock.t += (VERSIONED_TTL + 60) * 1000;
		n.state.src = () => new Response('{}', { status: 404 });
		n.state.origin = () => new Response('{}', { status: 404 });
		expect((await run(URL1, n)).text).toBe('RESIZED');
		expect(n.deps.cache.m.size).toBe(0);
		expect((await run(URL1, n)).res.status).toBe(404);
	});

	it('deletes it when the bucket render says 404 under the same version', async () => {
		const n = net();
		await run(URL1, n);
		n.clock.t += (VERSIONED_TTL + 60) * 1000;
		n.state.src = () => resolved(V1, '', ''); // same version, no clean copy: old path
		n.state.origin = () => new Response('{}', { status: 404 });
		await run(URL1, n);
		expect(n.deps.cache.m.size).toBe(0);
	});

	it('replaces it when the origin still names the same version', async () => {
		const n = net();
		await run(URL1, n);
		n.clock.t += (VERSIONED_TTL + 60) * 1000;
		n.state.r2 = () => resized('NEW');
		expect((await run(URL1, n)).text).toBe('RESIZED');
		n.calls.length = 0;
		const next = await run(URL1, n);
		expect(next.text).toBe('NEW');
		expect(next.res.headers.get('cache-control')).toBe(`private, max-age=${VERSIONED_TTL}`);
		expect(n.calls).toHaveLength(0);
	});
});

describe('in-flight renders', () => {
	it('register with waitUntil, so a render outlives the visitor who started it', async () => {
		let release;
		const gate = new Promise((r) => (release = r));
		const n = net();
		n.state.r2 = async () => {
			await gate;
			return resized();
		};
		const c = ctx();
		const p = handle(get(`${FILE}?w=480&v=${V1}`), ENV, c, n.deps);
		await new Promise((r) => setTimeout(r, 0));
		expect(c.jobs.length).toBe(1); // the render, registered before it settles
		release();
		await p;
		await c.done();
		// The entry is gone: a later miss renders again instead of waiting on the old one.
		n.deps.cache.m.clear();
		n.calls.length = 0;
		await run(`${FILE}?w=480&v=${V1}`, n);
		expect(n.calls.some((x) => x.url.startsWith(IMAGES))).toBe(true);
	});

	it('keeps formats apart', async () => {
		const n = net();
		const c = ctx();
		n.state.r2 = () => resized('X', 'image/webp');
		await Promise.all([
			handle(get(`${FILE}?w=480&v=${V1}`, AVIF), ENV, c, n.deps),
			handle(get(`${FILE}?w=480&v=${V1}`, { accept: 'image/webp' }), ENV, c, n.deps)
		]);
		await c.done();
		expect(n.calls.filter((x) => x.url.startsWith(IMAGES)).map((x) => x.init.cf.image.format).sort()).toEqual(['avif', 'webp']);
	});
});

describe('board resolver: one origin call per cold board', () => {
	const fileOf = (id) => `${ORIGIN}/api/mb/public/proj1/files/${id}`;
	const keysOf = (id) => ({
		key: `mbinspirations/${id}/crops_image_ab12.png/0123abcd_image_ab12.png`,
		thumb: `mbinspirations/${id}/thumbs_image_ab12.png/480x0_image_ab12.png`,
		ver: V1
	});
	const board = (ids) => () =>
		new Response(JSON.stringify(Object.fromEntries(ids.map((id) => [id, keysOf(id)]))), { status: 200, headers: { 'content-type': 'application/json' } });

	it('resolves 3 images of one board with a single /src call, also when they arrive together', async () => {
		const n = net();
		n.state.board = board(['ins1', 'ins2', 'ins3']);
		const outs = await Promise.all(['ins1', 'ins2', 'ins3'].map((id) => run(`${fileOf(id)}?w=480&v=${V1}`, n)));
		expect(outs.map((o) => o.text)).toEqual(['RESIZED', 'RESIZED', 'RESIZED']);
		expect(n.calls.filter((c) => c.url.endsWith('/src')).map((c) => c.url)).toEqual([BOARD_SRC]);
		expect(n.calls.find((c) => c.url === BOARD_SRC).init.headers['x-mb-resolve']).toBe('s3cret');
		const bucket = n.calls.filter((c) => c.url.startsWith(IMAGES)).map((c) => c.url).sort();
		expect(bucket).toEqual(['ins1', 'ins2', 'ins3'].map((id) => `${IMAGES}/${keysOf(id).thumb}`));
		// A fourth size of the same board within TTL: still no origin call.
		n.calls.length = 0;
		await run(`${fileOf('ins2')}?w=2048&v=${V1}`, n);
		expect(srcCalls(n)).toBe(0);
	});

	it('asks the board again after TTL', async () => {
		const n = net();
		n.state.board = board(['ins1', 'ins2']);
		await run(`${fileOf('ins1')}?w=480&v=${V1}`, n);
		n.clock.t += (TTL + 1) * 1000;
		n.calls.length = 0;
		await run(`${fileOf('ins2')}?w=480&v=${V1}`, n);
		expect(n.calls.filter((c) => c.url.endsWith('/src')).map((c) => c.url)).toEqual([BOARD_SRC]);
	});

	it('falls back to the per-image /src when the board route says 404 (older backend)', async () => {
		const n = net();
		n.state.board = () => new Response('{}', { status: 404 });
		const { text } = await run(`${FILE}?w=2048&v=${V1}`, n);
		expect(text).toBe('RESIZED');
		expect(n.calls.filter((c) => c.url.endsWith('/src')).map((c) => c.url)).toEqual([BOARD_SRC, `${FILE}/src`]);
		expect([...n.deps.cache.m.keys()]).toEqual([`${FILE}?w=2048&ver=${V1}&f=avif`]);
	});

	it('asks per image for an image the board answer does not name (added since)', async () => {
		const n = net();
		n.state.board = board(['other']);
		await run(`${FILE}?w=2048&v=${V1}`, n);
		expect(n.calls.filter((c) => c.url.endsWith('/src')).map((c) => c.url)).toEqual([BOARD_SRC, `${FILE}/src`]);
	});

	it('refuses an unclean key from the board answer, as from the per-image one', async () => {
		const n = net();
		n.state.board = () =>
			new Response(JSON.stringify({ ins1: { key: 'mbinspirations/ins1/image_ab12.png', thumb: '', ver: V1 } }), { status: 200 });
		n.state.origin = () => resized('VIA-ORIGIN');
		const { text } = await run(`${FILE}?w=2048&v=${V1}`, n);
		expect(text).toBe('VIA-ORIGIN');
		expect(n.calls.some((c) => c.url.startsWith(IMAGES))).toBe(false);
	});

	it('the stale check asks the per-image resolver, never the board answer kept at the edge', async () => {
		const n = net();
		await run(`${FILE}?w=2048&v=${V1}`, n);
		n.clock.t += (VERSIONED_TTL + 1) * 1000;
		n.calls.length = 0;
		await run(`${FILE}?w=2048&v=${V1}`, n);
		expect(n.calls.filter((c) => c.url.endsWith('/src')).map((c) => c.url)).toEqual([`${FILE}/src`]);
	});
});

describe('versioned copies stay fresh longer, and say where they came from', () => {
	const URL1 = `${FILE}?w=2048&v=${V1}`;

	it('MISS, then HIT with VERSIONED_TTL, then STALE past it; stored with VERSIONED_STALE', async () => {
		const n = net();
		const miss = await run(URL1, n);
		expect(miss.res.headers.get('x-cache')).toBe('MISS');
		expect(miss.res.headers.get('cache-control')).toBe(`private, max-age=${VERSIONED_TTL}`);
		expect(n.deps.cache.m.get(`${FILE}?w=2048&ver=${V1}&f=avif`).headers.get('cache-control')).toBe(`public, max-age=${VERSIONED_STALE}`);
		n.clock.t += 600_000; // 10 min: fresh for a versioned URL
		const hit = await run(URL1, n);
		expect(hit.res.headers.get('x-cache')).toBe('HIT');
		expect(hit.res.headers.get('cache-control')).toBe(`private, max-age=${VERSIONED_TTL - 600}`);
		n.clock.t += VERSIONED_TTL * 1000;
		const stale = await run(URL1, n);
		expect(stale.res.headers.get('x-cache')).toBe('STALE');
		expect(stale.res.headers.get('cache-control')).toBe('private, max-age=0');
	});

	it('an unversioned URL keeps TTL', async () => {
		const n = net();
		const { res } = await run(FILE, n);
		expect(res.headers.get('cache-control')).toBe(`private, max-age=${TTL}`);
		expect(res.headers.get('x-cache')).toBe('MISS');
	});

	it('a stale or forged ?v= gets TTL, not VERSIONED_TTL (nothing is stored for it)', async () => {
		const n = net();
		n.state.src = () => resolved(V2);
		const { res } = await run(URL1, n);
		expect(res.headers.get('cache-control')).toBe(`private, max-age=${TTL}`);
		expect(n.deps.cache.m.size).toBe(0);
	});
});
