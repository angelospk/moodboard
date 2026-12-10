// One image policy for both Workers: the private images (images.js) and the public board images
// (index.js). Same sizes, same qualities, same format choice, same ?w= convention.

/** Sizes the app may ask for (?w=), and the quality of each. */
export const SIZES = { 480: 75, 2048: 82, 4096: 85 };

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
 *  `avif: false` never picks AVIF. */
export function pickFormat(accept, { avif = true } = {}) {
	if (!accept) return 'webp';
	if (avif && listed(accept, 'image/avif')) return 'avif';
	return listed(accept, 'image/webp') ? 'webp' : 'jpeg';
}

/** The size asked for with ?w=, or null when it is missing or not one of SIZES. */
export function parseWidth(url) {
	const w = url.searchParams.get('w');
	return w !== null && Object.hasOwn(SIZES, w) ? { width: Number(w), quality: SIZES[w] } : null;
}

/** The cf.image options for one target size and Accept header (metadata always dropped). */
export function cfImageOptions(target, accept) {
	return { width: target.width, fit: 'scale-down', format: pickFormat(accept), quality: target.quality, metadata: 'none' };
}
