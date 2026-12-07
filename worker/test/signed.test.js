import { describe, expect, it } from 'vitest';
import { handle } from '../src/images.js';
import { signPath } from '../src/sign.js';

// The same vectors are pinned in server/mb/imagesign_test.go: the backend signs, the Worker checks.
const SECRET = 's3cret';
const PATH = '/mbinspirations/rec1abc/image_x1.png';
const FILE = 'https://images.haroldpoi.dev' + PATH;
const EXP = 2_000_000_000;
const SIG = 'XSI1j8_g5X2dIQ1ElQnfbGJ-PobMk3Io9bPTNDVfBcs';
// The source token of round 1 (HMAC of "<path>\nsrc"): it never expired, so it must not pass any more.
const OLD_SRC = 'kyahh_pkgsXZ41u9Iw6VbakHQkRwE5edY1F6cWoYiM4';
const NOW = (EXP - 10_000) * 1000; // 10,000 s before the signature ends

/** A stand-in for the Images binding: records each call, answers with the asked format. */
function transformer({ fail = false } = {}) {
	const calls = [];
	return {
		calls,
		input(stream) {
			const call = { stream, transforms: [] };
			calls.push(call);
			return {
				transform(t) {
					call.transforms.push(t);
					return this;
				},
				async output(o) {
					call.output = o;
					if (fail) throw new Error('quota');
					return { contentType: () => o.format, image: () => new Response('SMALL').body };
				}
			};
		}
	};
}

/** A stand-in for the private R2 bucket binding: objects by key, every get/head recorded. */
function bucket(objects = { [PATH.slice(1)]: { body: 'IMG', type: 'image/png' } }) {
	const reads = [];
	const object = (key, withBody) => {
		reads.push(key);
		const o = objects[key];
		if (!o) return null;
		return {
			...(withBody ? { body: new Response(o.body).body } : {}),
			size: o.body.length,
			httpEtag: '"e1"',
			httpMetadata: { contentType: o.type },
			writeHttpMetadata: (h) => h.set('content-type', o.type)
		};
	};
	return { reads, get: async (key) => object(key, true), head: async (key) => object(key, false) };
}

function fakeCache() {
	const m = new Map();
	const log = [];
	return {
		m,
		log,
		match: async (req) => (log.push(['match', req.url]), m.get(req.url)?.clone()),
		put: async (req, res) => (log.push(['put', req.url]), void m.set(req.url, res.clone()))
	};
}

const env = (over = {}) => ({ IMAGE_SIGN_SECRET: SECRET, REQUIRE_SIGNED: '1', TRANSFORM: transformer(), BUCKET: bucket(), ...over });
const ENV = env();

const get = (url, headers = {}) => new Request(url, { headers });
const img = (type = 'image/avif') => new Response('IMG', { status: 200, headers: { 'content-type': type } });

/** fetch is the public hostname: signed mode must never call it. */
function setup(env, ...responses) {
	const calls = [];
	const queue = [...responses];
	const jobs = [];
	const fetch = async (input, init) => {
		calls.push({ url: String(input.url ?? input), init });
		const next = queue.length > 1 ? queue.shift() : queue[0];
		if (next instanceof Error) throw next;
		return next.clone();
	};
	const cache = fakeCache();
	return { calls, cache, jobs, deps: { fetch, env, now: () => NOW, cache, waitUntil: (p) => void jobs.push(p) } };
}

describe('signatures', () => {
	it('match the backend: HMAC-SHA256 of "<path>\\n<exp>", base64url', async () => {
		expect(await signPath(SECRET, PATH, EXP)).toBe(SIG);
		expect(await signPath(SECRET, '/mbinspirations/rec1abc/a+b (1)&c.png', EXP)).toBe('O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc');
	});

	it('are checked on the decoded path, so the browser\'s encoding of a name passes (the backend signs the stored name)', async () => {
		const sig = 'O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc';
		const name = encodeURIComponent('a+b (1)&c.png');
		const { deps } = setup(env({ BUCKET: bucket({ 'mbinspirations/rec1abc/a+b (1)&c.png': { body: 'IMG', type: 'image/png' } }) }), img('image/png'));
		const res = await handle(get(`https://images.haroldpoi.dev/mbinspirations/rec1abc/${name}?w=480&exp=${EXP}&sig=${sig}`), deps);
		expect(res.status).toBe(200);
		const b = bucket();
		const bad = setup(env({ BUCKET: b }), img('image/png'));
		const broken = await handle(get(`https://images.haroldpoi.dev/mbinspirations/rec1abc/%E0%A4%A?w=480&exp=${EXP}&sig=${sig}`), bad.deps);
		expect(broken.status).toBe(403);
		expect(bad.calls).toHaveLength(0);
		expect(b.reads).toHaveLength(0);
	});
});

describe('signed mode (REQUIRE_SIGNED=1)', () => {
	it('refuses a request without a valid, unexpired signature for this path, and never reaches the bucket or the cache', async () => {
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
			`${FILE}?src=${OLD_SRC}`,
			`${FILE}?w=480&src=${OLD_SRC}`,
			'https://images.haroldpoi.dev/mbinspirations/rec1abc/thumbs_a/480x0_a'
		]) {
			const b = bucket();
			const { calls, cache, deps } = setup(env({ BUCKET: b }), img());
			const res = await handle(get(url), deps);
			expect(res.status, url).toBe(403);
			expect(res.headers.get('cache-control'), url).toBe('no-store');
			expect(calls, url).toHaveLength(0);
			expect(b.reads, url).toHaveLength(0);
			expect(cache.log, url).toHaveLength(0);
		}
	});

	it('a forged Via header does not skip the check, not even with the old source token', async () => {
		for (const url of [FILE, `${FILE}?src=${OLD_SRC}`]) {
			const b = bucket();
			const { calls, deps } = setup(env({ BUCKET: b }), img());
			const res = await handle(get(url, { via: '1.1 image-resizing' }), deps);
			expect(res.status, url).toBe(403);
			expect(calls, url).toHaveLength(0);
			expect(b.reads, url).toHaveLength(0);
		}
	});

	it('fails closed when the secret is missing', async () => {
		const b = bucket();
		const { calls, deps } = setup({ REQUIRE_SIGNED: '1', BUCKET: b }, img());
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(0);
		expect(b.reads).toHaveLength(0);
	});

	it('fails closed without the bucket binding: it never falls back to the public hostname', async () => {
		for (const url of [`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, `${FILE}?exp=${EXP}&sig=${SIG}`]) {
			const { calls, deps } = setup(env({ BUCKET: undefined }), img());
			const res = await handle(get(url), deps);
			expect(res.status, url).toBe(503);
			expect(res.headers.get('cache-control'), url).toBe('no-store');
			expect(calls, url).toHaveLength(0);
		}
	});

	it('resizes a signed request with the Images binding from the private bucket binding, never through the public hostname', async () => {
		const t = transformer();
		const b = bucket();
		const { calls, deps } = setup(env({ TRANSFORM: t, BUCKET: b }), img('image/png'));
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, { accept: 'image/avif' }), deps);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('SMALL');
		expect(res.headers.get('content-type')).toBe('image/avif');
		// Only this browser keeps it, and only until the signature ends: no reuse past it, not even offline.
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
		expect(res.headers.get('vary')).toBe('Accept');
		expect(calls).toHaveLength(0);
		expect(b.reads).toEqual([PATH.slice(1)]);
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0].transforms).toEqual([{ width: 480, fit: 'scale-down' }]);
		expect(t.calls[0].output).toEqual({ format: 'image/avif', quality: 75 });
	});

	it('reads the decoded stored name from the bucket', async () => {
		const sig = 'O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc';
		const key = 'mbinspirations/rec1abc/a+b (1)&c.png';
		const b = bucket({ [key]: { body: 'IMG', type: 'image/png' } });
		const { deps } = setup(env({ BUCKET: b }), img());
		const res = await handle(get(`https://images.haroldpoi.dev/mbinspirations/rec1abc/${encodeURIComponent('a+b (1)&c.png')}?exp=${EXP}&sig=${sig}`), deps);
		expect(res.status).toBe(200);
		expect(b.reads).toEqual([key]);
	});

	it('keeps the resized bytes after the signature check, keyed on path, size and format (not the signature)', async () => {
		const t = transformer();
		const b = bucket();
		const s = setup(env({ TRANSFORM: t, BUCKET: b }), img());
		const first = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, { accept: 'image/avif' }), s.deps);
		expect(await first.text()).toBe('SMALL');
		await Promise.all(s.jobs);
		expect(s.cache.m.size).toBe(1);
		const [cacheKey] = s.cache.m.keys();
		expect(cacheKey).not.toContain('sig=');
		expect(cacheKey).not.toContain('exp=');
		// The same image under a newer signature: from the cache, no bucket read, no transform.
		const later = EXP + 3600;
		const sig2 = await signPath(SECRET, PATH, later);
		const again = await handle(get(`${FILE}?w=480&exp=${later}&sig=${sig2}`, { accept: 'image/avif' }), { ...s.deps });
		expect(again.status).toBe(200);
		expect(await again.text()).toBe('SMALL');
		expect(again.headers.get('content-type')).toBe('image/avif');
		expect(again.headers.get('cache-control')).toBe('private, max-age=13600, must-revalidate');
		expect(t.calls).toHaveLength(1);
		expect(b.reads).toHaveLength(1);
		// Another format or size is a separate entry.
		await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, { accept: 'image/webp' }), s.deps);
		await handle(get(`${FILE}?w=2048&exp=${EXP}&sig=${SIG}`, { accept: 'image/avif' }), s.deps);
		await Promise.all(s.jobs);
		expect(t.calls).toHaveLength(3);
		expect(s.cache.m.size).toBe(3);
		expect(s.calls).toHaveLength(0);
	});

	it('caps the browser time at one day', async () => {
		const far = EXP + 1_000_000;
		const sig = await signPath(SECRET, PATH, far);
		const { deps } = setup(ENV, img());
		const res = await handle(get(`${FILE}?w=2048&exp=${far}&sig=${sig}`), deps);
		expect(res.headers.get('cache-control')).toBe('private, max-age=86400, must-revalidate');
	});

	it('serves the stored file of a signed request privately when resizing fails or the binding is missing, and keeps nothing', async () => {
		for (const e of [env({ TRANSFORM: transformer({ fail: true }) }), env({ TRANSFORM: undefined })]) {
			const { calls, cache, jobs, deps } = setup(e, img());
			const res = await handle(get(`${FILE}?w=2048&exp=${EXP}&sig=${SIG}`), deps);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe('IMG');
			expect(res.headers.get('content-type')).toBe('image/png');
			expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
			await Promise.all(jobs);
			expect(cache.m.size).toBe(0);
			expect(calls).toHaveLength(0);
		}
	});

	it('serves a signed request without a size from the bucket, privately', async () => {
		const { calls, deps } = setup(ENV, img());
		const res = await handle(get(`${FILE}?exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('IMG');
		expect(res.headers.get('content-type')).toBe('image/png');
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
		expect(calls).toHaveLength(0);
		const head = await handle(new Request(`${FILE}?exp=${EXP}&sig=${SIG}`, { method: 'HEAD' }), deps);
		expect(head.status).toBe(200);
		expect(head.headers.get('content-type')).toBe('image/png');
		const post = await handle(new Request(`${FILE}?exp=${EXP}&sig=${SIG}`, { method: 'POST' }), deps);
		expect(post.status).toBe(405);
	});

	it('answers 404 for a missing file', async () => {
		for (const q of ['?w=480&', '?']) {
			const { deps } = setup(env({ BUCKET: bucket({}) }), img());
			const res = await handle(get(`${FILE}${q}exp=${EXP}&sig=${SIG}`), deps);
			expect(res.status, q).toBe(404);
		}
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
