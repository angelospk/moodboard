import { pb } from './pb';

/** 768px fits a single Gemini vision tile (258 tokens instead of 2–4 tiles) and halves upload size. */
const MAX_SIDE = 768;

/** Shrink to ~768px (JPEG) so the model call is fast; the original blob when the canvas API is missing. */
async function smallBlob(dataUrl: string): Promise<Blob> {
	const original = await (await fetch(dataUrl)).blob();
	if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return original;
	let bitmap: ImageBitmap | null = null;
	try {
		bitmap = await createImageBitmap(original, { imageOrientation: 'from-image' });
		const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
		const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
		const context = canvas.getContext('2d');
		if (!context) return original;
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.75 });
	} catch {
		return original;
	} finally {
		bitmap?.close();
	}
}

export interface LabelSuggestion {
	/** A level id of the user, or ''. */
	level: string;
	tags: string[];
}

/**
 * Ask the server which level and tags fit an image that is not saved yet. Resolves to null when
 * the user has AI off, the daily limit is reached, or anything fails: the form then stays as it is.
 */
export async function suggestLabels(dataUrl: string): Promise<LabelSuggestion | null> {
	try {
		const form = new FormData();
		form.append('image', await smallBlob(dataUrl), 'image.jpg');
		const out = await pb.send<{ enabled?: boolean; level?: string; tags?: string[] }>('/api/mb/suggest', {
			method: 'POST',
			body: form,
			requestKey: null, // never cancelled by another request
		});
		if (!out?.enabled) return null;
		return { level: out.level ?? '', tags: Array.isArray(out.tags) ? out.tags : [] };
	} catch {
		return null;
	}
}
