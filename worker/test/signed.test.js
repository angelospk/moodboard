import { describe, expect, it } from 'vitest';
import { handle } from '../src/images.js';
import { signPath, srcToken } from '../src/sign.js';

// The same vectors are pinned in server/mb/imagesign_test.go: the backend signs, the Worker checks.
const SECRET = 's3cret';
const PATH = '/mbinspirations/rec1abc/image_x1.png';
const FILE = 'https://images.haroldpoi.dev' + PATH;
const EXP = 2_000_000_000;
const SIG = 'XSI1j8_g5X2dIQ1ElQnfbGJ-PobMk3Io9bPTNDVfBcs';
const SRC = 'kyahh_pkgsXZ41u9Iw6VbakHQkRwE5edY1F6cWoYiM4';
const NOW = (EXP - 10_000) * 1000; // 10,000 s before the signature ends
const ENV = { IMAGE_SIGN_SECRET: SECRET, REQUIRE_SIGNED: '1' };

const get = (url, headers = {}) => new Request(url, { headers });
const img = (type = 'image/avif') => new Response('IMG', { status: 200, headers: { 'content-type': type } });

function setup(env, ...responses) {
	const calls = [];
	const queue = [...responses];
	const fetch = async (input, init) => {
		calls.push({ url: String(input.url ?? input), init });
		const next = queue.length > 1 ? queue.shift() : queue[0];
		if (next instanceof Error) throw next;
		return next.clone();
	};
	return { calls, deps: { fetch, env, now: () => NOW } };
}

describe('signatures', () => {
	it('match the backend: HMAC-SHA256 of "<path>\\n<exp>", base64url', async () => {
		expect(await signPath(SECRET, PATH, EXP)).toBe(SIG);
		expect(await srcToken(SECRET, PATH)).toBe(SRC);
	});
});

describe('signed mode (REQUIRE_SIGNED=1)', () => {
	it('refuses a request without a valid, unexpired signature for this path, and never reaches the bucket', async () => {
		const other = await signPath(SECRET, '/mbinspirations/rec1abc/other.png', EXP);
		const late = await signPath(SECRET, PATH, NOW / 1000 - 1);
		for (const url of [
			FILE + '?w=480',
			FILE,
			`${FILE}?w=480&exp=${EXP}&sig=wrong`,
			`${FILE}?w=480&exp=${EXP + 1}&sig=${SIG}`,
			`${FILE}?w=480&exp=${EXP}&sig=${other}`,
			`${FILE}?w=480&exp=${NOW / 1000 - 1}&sig=${late}`,
			`${FILE}?w=480&exp=${EXP}`,
			`${FILE}?src=wrong`,
			'https://images.haroldpoi.dev/mbinspirations/rec1abc/thumbs_a/480x0_a'
		]) {
			const { calls, deps } = setup(ENV, img());
			const res = await handle(get(url), deps);
			expect(res.status, url).toBe(403);
			expect(res.headers.get('cache-control'), url).toBe('no-store');
			expect(calls, url).toHaveLength(0);
		}
	});

	it('a forged Via header does not skip the check', async () => {
		const { calls, deps } = setup(ENV, img());
		const res = await handle(get(FILE, { via: '1.1 image-resizing' }), deps);
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it('fails closed when the secret is missing', async () => {
		const { calls, deps } = setup({ REQUIRE_SIGNED: '1' }, img());
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it('resizes a signed request from a stable source URL and lets only this browser keep it until the signature ends', async () => {
		const { calls, deps } = setup(ENV, img());
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, { accept: 'image/avif' }), deps);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000');
		expect(calls).toHaveLength(1);
		// No exp/sig in the source URL: a new signature must not count as a new transformation.
		expect(calls[0].url).toBe(`${FILE}?src=${SRC}`);
		expect(calls[0].init.cf.image.width).toBe(480);
	});

	it('caps the browser time at one day', async () => {
		const far = EXP + 1_000_000;
		const sig = await signPath(SECRET, PATH, far);
		const { deps } = setup(ENV, img());
		const res = await handle(get(`${FILE}?w=2048&exp=${far}&sig=${sig}`), deps);
		expect(res.headers.get('cache-control')).toBe('private, max-age=86400');
	});

	it('serves the stored file of a signed request privately when resizing fails', async () => {
		const { calls, deps } = setup(ENV, new Error('quota'), img('image/png'));
		const res = await handle(get(`${FILE}?w=2048&exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000');
		expect(calls).toHaveLength(2);
		expect(calls[1].url).toBe(`${FILE}?src=${SRC}`);
		expect(calls[1].init.cf).toBeUndefined();
	});

	it('passes a signed request without a size, and the resizer subrequest with the source token, to the bucket', async () => {
		for (const [url, headers] of [
			[`${FILE}?exp=${EXP}&sig=${SIG}`, {}],
			[`${FILE}?src=${SRC}`, { via: '1.1 image-resizing' }]
		]) {
			const stored = new Response('IMG', { status: 200, headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=14400' } });
			const { calls, deps } = setup(ENV, stored);
			const res = await handle(get(url, headers), deps);
			expect(res.status, url).toBe(200);
			// A browser's copy ends with its signature; the resizer's source keeps R2's headers.
			expect(res.headers.get('cache-control'), url).toBe(headers.via ? 'public, max-age=14400' : 'private, max-age=10000');
			expect(calls, url).toHaveLength(1);
			expect(calls[0].init?.cf, url).toBeUndefined();
		}
	});

	it('passes a 404 through', async () => {
		const { deps } = setup(ENV, new Response('', { status: 404 }));
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(404);
	});
});

describe('default mode (no REQUIRE_SIGNED)', () => {
	it('keeps the current behaviour, also when the secret is already set', async () => {
		const { calls, deps } = setup({ IMAGE_SIGN_SECRET: SECRET }, img());
		const res = await handle(get(FILE + '?w=480'), deps);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
		expect(calls[0].url).toBe(FILE);
	});
});
