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
					return { contentType: () => o.format, image: () => new Response('SMALL').body, response: () => new Response('SMALL') };
				}
			};
		}
	};
}
const env = (over = {}) => ({ IMAGE_SIGN_SECRET: SECRET, REQUIRE_SIGNED: '1', TRANSFORM: transformer(), ...over });
const ENV = env();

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
		expect(await signPath(SECRET, '/mbinspirations/rec1abc/a+b (1)&c.png', EXP)).toBe('O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc');
	});

	it('are checked on the decoded path, so the browser\'s encoding of a name passes (the backend signs the stored name)', async () => {
		const sig = 'O1SMBjm8RSOIVCM2620Nx3wBRO2GPoOPefGIeBPWRKc';
		const name = encodeURIComponent('a+b (1)&c.png');
		const { deps } = setup(ENV, img('image/png'));
		const res = await handle(get(`https://images.haroldpoi.dev/mbinspirations/rec1abc/${name}?w=480&exp=${EXP}&sig=${sig}`), deps);
		expect(res.status).toBe(200);
		const bad = setup(ENV, img('image/png'));
		const broken = await handle(get(`https://images.haroldpoi.dev/mbinspirations/rec1abc/%E0%A4%A?w=480&exp=${EXP}&sig=${sig}`), bad.deps);
		expect(broken.status).toBe(403);
		expect(bad.calls).toHaveLength(0);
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
			`${FILE}?src=${OLD_SRC}`,
			`${FILE}?w=480&src=${OLD_SRC}`,
			'https://images.haroldpoi.dev/mbinspirations/rec1abc/thumbs_a/480x0_a'
		]) {
			const { calls, deps } = setup(ENV, img());
			const res = await handle(get(url), deps);
			expect(res.status, url).toBe(403);
			expect(res.headers.get('cache-control'), url).toBe('no-store');
			expect(calls, url).toHaveLength(0);
		}
	});

	it('a forged Via header does not skip the check, not even with the old source token', async () => {
		for (const url of [FILE, `${FILE}?src=${OLD_SRC}`]) {
			const { calls, deps } = setup(ENV, img());
			const res = await handle(get(url, { via: '1.1 image-resizing' }), deps);
			expect(res.status, url).toBe(403);
			expect(calls, url).toHaveLength(0);
		}
	});

	it('fails closed when the secret is missing', async () => {
		const { calls, deps } = setup({ REQUIRE_SIGNED: '1' }, img());
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it('resizes a signed request with the Images binding from the bucket file, never through a public source URL', async () => {
		const t = transformer();
		const { calls, deps } = setup(env({ TRANSFORM: t }), img('image/png'));
		const res = await handle(get(`${FILE}?w=480&exp=${EXP}&sig=${SIG}`, { accept: 'image/avif' }), deps);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe('SMALL');
		expect(res.headers.get('content-type')).toBe('image/avif');
		// Only this browser keeps it, and only until the signature ends: no reuse past it, not even offline.
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
		expect(res.headers.get('vary')).toBe('Accept');
		// One read of the stored file (this Worker's own subrequest goes to the bucket), no cf.image.
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toBe(FILE);
		expect(calls[0].init?.cf).toBeUndefined();
		expect(t.calls).toHaveLength(1);
		expect(t.calls[0].transforms).toEqual([{ width: 480, fit: 'scale-down' }]);
		expect(t.calls[0].output).toEqual({ format: 'image/avif', quality: 75 });
	});

	it('caps the browser time at one day', async () => {
		const far = EXP + 1_000_000;
		const sig = await signPath(SECRET, PATH, far);
		const { deps } = setup(ENV, img());
		const res = await handle(get(`${FILE}?w=2048&exp=${far}&sig=${sig}`), deps);
		expect(res.headers.get('cache-control')).toBe('private, max-age=86400, must-revalidate');
	});

	it('serves the stored file of a signed request privately when resizing fails or the binding is missing', async () => {
		for (const e of [env({ TRANSFORM: transformer({ fail: true }) }), env({ TRANSFORM: undefined })]) {
			const { calls, deps } = setup(e, img('image/png'));
			const res = await handle(get(`${FILE}?w=2048&exp=${EXP}&sig=${SIG}`), deps);
			expect(res.status).toBe(200);
			expect(res.headers.get('content-type')).toBe('image/png');
			expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
			for (const c of calls) {
				expect(c.url).toBe(FILE);
				expect(c.init?.cf).toBeUndefined();
			}
		}
	});

	it('passes a signed request without a size to the bucket, privately', async () => {
		const stored = new Response('IMG', { status: 200, headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=14400' } });
		const { calls, deps } = setup(ENV, stored);
		const res = await handle(get(`${FILE}?exp=${EXP}&sig=${SIG}`), deps);
		expect(res.status).toBe(200);
		expect(res.headers.get('cache-control')).toBe('private, max-age=10000, must-revalidate');
		expect(calls).toHaveLength(1);
		expect(calls[0].init?.cf).toBeUndefined();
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
