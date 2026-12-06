// Signed image URLs. The backend (server/mb/imagesign.go) knows who may see an image; it gives the app
// URLs that carry exp (unix seconds) and sig = base64url(HMAC-SHA256(secret, "<path>\n<exp>")). The
// image Worker checks them, so a copied URL stops working when exp passes.
//
// The source token (src = base64url(HMAC-SHA256(secret, "<path>\nsrc"))) never reaches a browser: the
// Workers put it on their own requests to the bucket, which Cloudflare's resizer sends back through
// the image Worker. It does not change with exp, so a new signature never counts as a new image
// transformation.

const enc = new TextEncoder();

async function hmac(secret, message) {
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
}

function b64url(bytes) {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The signature of a URL path that is valid until exp (unix seconds). */
export async function signPath(secret, path, exp) {
	return b64url(await hmac(secret, `${path}\n${exp}`));
}

/** The source token of a URL path (Worker-to-bucket requests only). */
export async function srcToken(secret, path) {
	return b64url(await hmac(secret, `${path}\nsrc`));
}

/** Constant-time compare of two strings of the same alphabet. */
function same(a, b) {
	if (typeof a !== 'string' || a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

/** How the request may pass: { exp } for a valid browser signature, { src: true } for a valid source
 *  token, null otherwise (no secret, missing, wrong, or expired). */
export async function checkSigned(secret, url, nowMs) {
	if (!secret) return null;
	const src = url.searchParams.get('src');
	if (src !== null) return same(src, await srcToken(secret, url.pathname)) ? { src: true } : null;
	const exp = url.searchParams.get('exp');
	const sig = url.searchParams.get('sig');
	if (!exp || !/^\d{1,12}$/.test(exp) || !sig) return null;
	if (Number(exp) * 1000 <= nowMs) return null;
	return same(sig, await signPath(secret, url.pathname, exp)) ? { exp: Number(exp) } : null;
}
