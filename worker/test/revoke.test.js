import { describe, expect, it } from 'vitest';
import { handle, TTL, VERSIONED_TTL } from '../src/index.js';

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


// A versioned copy names one picture, not a permission. Every cached copy is served only after the
// board (or the image) was confirmed public within the last TTL seconds, so a board made private, or an
// image hidden, stops showing within TTL, also for an old ?v= URL. Browsers keep a copy at most TTL.
describe('revocation: no cached copy outlives TTL after the board goes private', () => {
	const URL1 = `${FILE}?w=2048&v=${V1}`;
	const gone = () => new Response('not found', { status: 404 });

	it('a fresh versioned copy is not served once the board is private (after TTL)', async () => {
		const n = net();
		await run(URL1, n);
		n.state.src = gone;
		n.state.board = gone;
		n.state.origin = gone;
		n.clock.t += (TTL + 1) * 1000; // well inside VERSIONED_TTL
		const after = await run(URL1, n);
		expect(after.res.status).toBe(404);
		expect(after.text).not.toBe('RESIZED');
	});

	it('a stale versioned copy is not served once the board is private', async () => {
		const n = net();
		await run(URL1, n);
		n.state.src = gone;
		n.state.board = gone;
		n.state.origin = gone;
		n.clock.t += (VERSIONED_TTL + 60) * 1000;
		const after = await run(URL1, n);
		expect(after.res.status).toBe(404);
	});

	it('still public after TTL: one board call, then the copy answers', async () => {
		const n = net();
		await run(URL1, n);
		n.clock.t += (TTL + 1) * 1000;
		n.calls.length = 0;
		const again = await run(URL1, n);
		expect(again.text).toBe('RESIZED');
		expect(again.res.headers.get('x-cache')).toBe('HIT');
		expect(n.calls.map((c) => c.url)).toEqual([BOARD_SRC]);
	});

	it('an old ?v= of a recropped picture gets the current picture, not the old copy', async () => {
		const n = net();
		await run(URL1, n);
		n.state.src = () => resolved(V2);
		n.state.r2 = () => resized('NEW');
		n.clock.t += (TTL + 1) * 1000;
		const after = await run(URL1, n);
		expect(after.text).toBe('NEW');
	});

	it('fails closed: when the origin cannot confirm, the cached copy is not served', async () => {
		const n = net();
		await run(URL1, n);
		const down = () => {
			throw new Error('origin down');
		};
		n.state.src = down;
		n.state.board = down;
		n.state.origin = () => new Response('bad gateway', { status: 502 });
		n.clock.t += (TTL + 1) * 1000;
		const after = await run(URL1, n);
		expect(after.res.status).not.toBe(200);
	});

	it('browsers keep a versioned copy at most TTL seconds', async () => {
		const n = net();
		const miss = await run(URL1, n);
		expect(miss.res.headers.get('cache-control')).toBe(`private, max-age=${TTL}`);
		const hit = await run(URL1, n);
		expect(hit.res.headers.get('cache-control')).toMatch(/^private, max-age=(\d+)$/);
		expect(Number(hit.res.headers.get('cache-control').split('=')[1])).toBeLessThanOrEqual(TTL);
	});
});

describe('revocation: the 60 s bound counts from the confirmation request, also in browsers', () => {
	const URL1 = `${FILE}?w=2048&v=${V1}`;
	const maxAge = (res) => Number(res.headers.get('cache-control').match(/max-age=(\d+)/)[1]);

	it('a copy served on a 59 s old confirmation lets the browser keep it at most 1 s', async () => {
		const n = net();
		await run(URL1, n); // confirms the board at t0
		n.clock.t += 59_000;
		const hit = await run(URL1, n);
		expect(hit.res.headers.get('x-cache')).toBe('HIT');
		expect(maxAge(hit.res)).toBeLessThanOrEqual(1);
	});

	it('a slow confirmation is dated from when it was asked, not when it answered', async () => {
		const n = net();
		const slow = n.state.board;
		n.state.board = async () => {
			n.clock.t += 2_000; // the board call takes 2 s
			return slow();
		};
		const asked = n.clock.t;
		await run(URL1, n);
		n.state.board = slow;
		n.clock.t = asked + TTL * 1000 + 500; // 60.5 s after the question, 58.5 s after the answer
		n.calls.length = 0;
		await run(URL1, n);
		expect(n.calls.map((c) => c.url)).toContain(BOARD_SRC); // expired: asked again
	});

	it('a miss gives the browser only what is left of the confirmation', async () => {
		const n = net();
		await run(`${ORIGIN}/api/mb/public/proj1/files/ins9?w=480&v=${V1}`, n).catch(() => {});
		n.clock.t += 50_000; // board answer is 50 s old
		const miss = await run(`${FILE}?w=480&v=${V1}`, n);
		expect(miss.res.headers.get('x-cache')).toBe('MISS');
		expect(maxAge(miss.res)).toBeLessThanOrEqual(10);
	});

	it('the board JSON is dated from the request to the origin', async () => {
		const n = net();
		const BOARD = `${ORIGIN}/api/mb/public/proj1`;
		n.state.origin = async () => {
			n.clock.t += 2_000;
			return new Response('{"title":"x"}', { status: 200, headers: { 'content-type': 'application/json' } });
		};
		const first = await run(BOARD, n, { accept: 'application/json' });
		expect(maxAge(first.res)).toBeLessThanOrEqual(TTL - 2);
	});

	it('a per-image confirmation that took longer than TTL confirms nothing', async () => {
		const n = net();
		await run(URL1, n); // copy stored
		n.clock.t += (TTL + 1) * 1000;
		n.state.board = () => new Response('{}', { status: 404 }); // board route gone: per-image fallback
		const slowSrc = n.state.src;
		n.state.src = async () => {
			n.clock.t += (TTL + 1) * 1000;
			return slowSrc();
		};
		n.state.origin = () => new Response('gone', { status: 404 });
		const out = await run(URL1, n);
		expect(out.res.status).toBe(404);
	});
});

describe('revocation while a cache miss renders', () => {
	for (const state of ['revoked', 'changed', 'public']) {
		it(`rechecks an expired confirmation after a slow render: ${state}`, async () => {
			const n = net();
			await run(`${FILE}?w=480&v=${V1}`, n); // confirmation at t=0
			n.clock.t += 59_000;
			n.state.r2 = () => {
				n.clock.t += 2_000; // the new size is ready at t=61
				if (state === 'revoked') {
					n.state.board = n.state.src = n.state.origin = () => new Response('gone', { status: 404 });
				} else if (state === 'changed') {
					n.state.src = () => resolved(V2);
					n.state.origin = () => resized('CURRENT');
				}
				return resized('OLD_RENDER');
			};
			const out = await run(`${FILE}?w=2048&v=${V1}`, n);
			if (state === 'revoked') expect(out.res.status).toBe(404);
			else expect(out.text).toBe(state === 'changed' ? 'CURRENT' : 'OLD_RENDER');
			expect(n.calls.filter((c) => c.url === BOARD_SRC)).toHaveLength(2);
		});
	}
});
