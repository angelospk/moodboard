// Signed image URLs. The backend (server/mb/imagesign.go) knows who may see an image; it gives the app
// URLs that carry exp (unix seconds) and sig = base64url(HMAC-SHA256(secret, "<path>\n<exp>")), where
// <path> is the decoded path ("/mbinspirations/<id>/<stored name>"). The image Worker checks them, so a
// copied URL stops working when exp passes. There is no pass that does not expire: the Worker reads the
// bucket itself (see images.js), so no Worker-made URL with a pass in it can end up in a log.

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

/** Constant-time compare of two strings of the same alphabet. */
function same(a, b) {
	if (typeof a !== 'string' || a.length !== b.length) return false;
	let d = 0;
	for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}

/** { exp } for a valid, unexpired browser signature of this path; null otherwise (no secret, missing,
 *  wrong, expired, a malformed path, or a `src` parameter: the old source token is refused). */
export async function checkSigned(secret, url, nowMs) {
	if (!secret || url.searchParams.has('src')) return null;
	const exp = url.searchParams.get('exp');
	const sig = url.searchParams.get('sig');
	if (!exp || !/^\d{1,12}$/.test(exp) || !sig) return null;
	if (Number(exp) * 1000 <= nowMs) return null;
	let path;
	try {
		path = decodeURIComponent(url.pathname);
	} catch {
		return null;
	}
	return same(sig, await signPath(secret, path, exp)) ? { exp: Number(exp) } : null;
}
