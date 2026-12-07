// Moodboard private images. Sits in front of the R2 bucket's custom domain (images.haroldpoi.dev).
//
// The app asks for GET /mbinspirations/<record>/<file>?w=480 (a card thumbnail), ?w=2048 (the
// image in the panel and the viewer) or ?w=4096 (only when the user zooms in the viewer). Cloudflare resizes the stored file (cf.image), picks AVIF,
// WebP or JPEG from the Accept header, and drops metadata. The browser and the edge keep the result
// for a year: the path holds a random file name, so a file never changes under the same URL.
// If resizing is not possible (quota used up, unsupported file, error), the stored file is served
// as it is. A request without ?w, or for any other path, goes to R2 unchanged.
//
// Signed mode (REQUIRE_SIGNED=1, secret IMAGE_SIGN_SECRET; see sign.js): every request needs a valid,
// unexpired signature for its path; anything else gets 403 and never reaches R2. The Worker reads the
// stored file through the private bucket binding BUCKET (never the public hostname: the bucket's public
// access is then off; without the binding it answers 503) and resizes it with the Images binding
// TRANSFORM, so no source URL with a pass in it exists. A resized copy is kept in the edge cache after
// the check, keyed on path, size and format (not the signature), so a new signature does not re-run the
// transform. The browser may keep a signed answer only until the signature ends (at most a day), and no
// shared cache may keep that answer. Off (the default), nothing changes.

import { checkSigned } from './sign.js';

/** Does the Accept header name this media type itself, with q above 0? A wildcard (image/*, a
 *  Safari header that also matches AVIF) does not count: only a named type proves support. */
function listed(accept, type) {
	return accept.split(',').some((part) => {
		const [range, ...params] = part.trim().toLowerCase().split(';').map((x) => x.trim());
		const q = params.find((p) => p.startsWith('q='));
		return range === type && (q === undefined || Number.parseFloat(q.slice(2)) > 0);
	});
}

/** The output format for an Accept header. Cloudflare's format 'auto' keeps a PNG source as PNG
 *  (measured: 125 KB instead of 8 KB), so the format is chosen here. A missing header gets WebP.
 *  `avif: false` never picks AVIF (the public images use WebP: it encodes faster on a cold request). */
export function pickFormat(accept, { avif = true } = {}) {
	if (!accept) return 'webp';
	if (avif && listed(accept, 'image/avif')) return 'avif';
	return listed(accept, 'image/webp') ? 'webp' : 'jpeg';
}

// Record ids: PocketBase ids (a-z0-9) and the UUIDs imported from Supabase (with dashes).
const FILE_PATH = /^\/mbinspirations\/[a-z0-9-]+\/[^/]+$/;
/** Sizes the app may ask for, and the quality of each. Any other ?w passes through unchanged. */
export const SIZES = { 480: 75, 2048: 82, 4096: 85 };

/** The size to make, or null when this request is not a resize request. */
export function parseTarget(url) {
	if (!FILE_PATH.test(url.pathname)) return null;
	const w = url.searchParams.get('w');
	return w !== null && Object.hasOwn(SIZES, w) ? { width: Number(w), quality: SIZES[w] } : null;
}

const CACHE = 'public, max-age=31536000, immutable';
const MAX_PRIVATE_AGE = 86400;

const denied = () => new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
const plain = (status, text) => new Response(text, { status, headers: { 'cache-control': 'no-store' } });

/** The answer with private caching that ends with the signature (must-revalidate: no reuse past it). */
function privately(res, pass, nowMs) {
	const headers = new Headers(res.headers);
	const left = Math.min(MAX_PRIVATE_AGE, Math.max(0, pass.exp - Math.floor(nowMs / 1000)));
	headers.set('cache-control', `private, max-age=${left}, must-revalidate`);
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** A bucket object as an answer, as it is stored (no body for HEAD); null when it is missing. */
function asResponse(obj) {
	if (!obj) return null;
	const headers = new Headers();
	obj.writeHttpMetadata(headers);
	headers.set('etag', obj.httpEtag);
	headers.set('content-length', String(obj.size));
	return new Response(obj.body ?? null, { status: 200, headers });
}

/** How long the edge keeps a resized copy. It sits behind the signature check, and a stored name never
 *  changes its file, so it may stay long; the edge drops it sooner when it is not asked for. */
const RESIZED_CACHE = 'public, max-age=2592000';

async function handleSigned(request, { env, now, cache, waitUntil }) {
	const url = new URL(request.url);
	const pass = await checkSigned(env.IMAGE_SIGN_SECRET, url, now());
	if (!pass) return denied();
	// The private bucket binding only: the bucket has no public address in this mode.
	if (!env.BUCKET) return plain(503, 'Bucket binding missing');
	if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method Not Allowed');
	const key = decodeURIComponent(url.pathname).slice(1); // checkSigned decoded it already
	const target = request.method === 'GET' ? parseTarget(url) : null;
	const missing = () => plain(404, 'Not Found');
	if (!target) {
		const obj = request.method === 'HEAD' ? await env.BUCKET.head(key) : await env.BUCKET.get(key);
		return privately(asResponse(obj) ?? missing(), pass, now());
	}

	// The resized copy, kept after the check under the path, size and format, not the signature: a new
	// signature or another viewer of the same image does not decode and encode it again.
	const format = pickFormat(request.headers.get('accept'));
	const cacheKey = new Request(`${url.origin}${url.pathname}?w=${target.width}&f=${format}`);
	const hit = cache ? await cache.match(cacheKey) : null;
	if (hit) return privately(hit, pass, now());

	const obj = await env.BUCKET.get(key);
	if (!obj) return privately(missing(), pass, now());
	const type = obj.httpMetadata?.contentType || '';
	if (!env.TRANSFORM || !type.startsWith('image/')) return privately(asResponse(obj), pass, now());
	try {
		const out = await env.TRANSFORM.input(obj.body)
			.transform({ width: target.width, fit: 'scale-down' })
			.output({ format: `image/${format}`, quality: target.quality });
		const headers = new Headers({ 'content-type': out.contentType(), vary: 'Accept', 'access-control-allow-origin': '*' });
		const res = new Response(out.image(), { status: 200, headers });
		if (cache && waitUntil) {
			const copy = new Headers(headers);
			copy.set('cache-control', RESIZED_CACHE);
			waitUntil(cache.put(cacheKey, new Response(res.clone().body, { status: 200, headers: copy })).catch(() => {}));
		}
		return privately(res, pass, now());
	} catch {
		// e.g. the free transformation quota is used up: the stored file (its body was read, so ask again)
		return privately(asResponse(await env.BUCKET.get(key)) ?? missing(), pass, now());
	}
}

export async function handle(request, { fetch, env = {}, now = Date.now, cache, waitUntil }) {
	if (env.REQUIRE_SIGNED === '1') return handleSigned(request, { env, now, cache, waitUntil });
	const url = new URL(request.url);
	const target = request.method === 'GET' ? parseTarget(url) : null;
	// A request from the resizer itself must reach R2 as it is (no loop).
	if (!target || /image-resizing/.test(request.headers.get('via') || '')) return fetch(request);

	const origin = new URL(url);
	origin.search = '';
	const accept = request.headers.get('accept') || '*/*';
	const format = pickFormat(request.headers.get('accept'));
	let res = null;
	try {
		res = await fetch(origin, {
			headers: { accept },
			cf: { image: { width: target.width, fit: 'scale-down', format, quality: target.quality, metadata: 'none' } }
		});
	} catch {
		// e.g. the free transformation quota is used up: fall through to the stored file
	}
	const type = res?.headers.get('content-type') || '';
	if (res && res.status === 404) return res;
	if (!res || !res.ok || !type.startsWith('image/')) return fetch(origin, { headers: { accept } });
	const headers = new Headers(res.headers);
	headers.set('cache-control', CACHE);
	headers.set('vary', 'Accept');
	headers.set('access-control-allow-origin', '*');
	return new Response(res.body, { status: 200, headers });
}

export default {
	fetch(request, env, ctx) {
		return handle(request, { fetch: (input, init) => fetch(input, init), env, cache: caches.default, waitUntil: (p) => ctx.waitUntil(p) });
	}
};
