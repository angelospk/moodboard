// shrinkIfHuge: only re-encode what is over the storage budget, never throw.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shrinkIfHuge } from '../src/lib/image';

const small = 'data:image/png;base64,AAAA';
const huge = 'data:image/png;base64,' + 'A'.repeat(7_000_001);

afterEach(() => vi.unstubAllGlobals());

describe('shrinkIfHuge', () => {
	it('returns a small image unchanged', async () => {
		expect(await shrinkIfHuge(small, 'image/png')).toEqual({ dataUrl: small, mime: 'image/png' });
	});

	it('returns a huge image unchanged when the canvas API is missing', async () => {
		vi.stubGlobal('OffscreenCanvas', undefined);
		expect(await shrinkIfHuge(huge, 'image/png')).toEqual({ dataUrl: huge, mime: 'image/png' });
	});

	it('returns the original when decoding fails', async () => {
		vi.stubGlobal('OffscreenCanvas', class {});
		vi.stubGlobal('createImageBitmap', async () => {
			throw new Error('bad image');
		});
		vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
		expect(await shrinkIfHuge(huge, 'image/png')).toEqual({ dataUrl: huge, mime: 'image/png' });
	});

	it('closes the bitmap after a re-encode and after a failed one', async () => {
		const closed: string[] = [];
		const bitmap = (name: string) => ({ width: 10, height: 10, close: () => closed.push(name) });
		vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
		vi.stubGlobal('FileReader', class {
			result = '';
			onload: () => void = () => {};
			readAsDataURL(b: Blob) {
				this.result = `data:${b.type};base64,Zm9v`;
				queueMicrotask(() => this.onload());
			}
		});
		vi.stubGlobal('createImageBitmap', async () => bitmap('ok'));
		vi.stubGlobal('OffscreenCanvas', class {
			getContext() {
				return { drawImage() {} };
			}
			async convertToBlob() {
				return new Blob(['j'], { type: 'image/jpeg' });
			}
		});
		await shrinkIfHuge(huge, 'image/png');
		vi.stubGlobal('createImageBitmap', async () => bitmap('fail'));
		vi.stubGlobal('OffscreenCanvas', class {
			getContext() {
				return { drawImage() {} };
			}
			async convertToBlob(): Promise<Blob> {
				throw new Error('encode failed');
			}
		});
		await shrinkIfHuge(huge, 'image/png');
		expect(closed).toEqual(['ok', 'fail']);
	});

	it('re-encodes a huge image to JPEG at the same size', async () => {
		const drawn: number[][] = [];
		class FakeCanvas {
			constructor(public width: number, public height: number) {}
			getContext() {
				return { drawImage: (...a: unknown[]) => drawn.push(a.slice(1) as number[]) };
			}
			async convertToBlob(o: { type: string; quality: number }) {
				expect(o).toEqual({ type: 'image/jpeg', quality: 0.85 });
				return new Blob(['jpegbytes'], { type: 'image/jpeg' });
			}
		}
		// Node has no FileReader; blobToDataUrl needs one.
		class FakeReader {
			result = '';
			onload: () => void = () => {};
			onerror: () => void = () => {};
			error = null;
			readAsDataURL(b: Blob) {
				this.result = `data:${b.type};base64,Zm9v`;
				queueMicrotask(() => this.onload());
			}
		}
		vi.stubGlobal('FileReader', FakeReader);
		vi.stubGlobal('OffscreenCanvas', FakeCanvas);
		vi.stubGlobal('createImageBitmap', async () => ({ width: 4000, height: 3000, close() {} }));
		vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
		const out = await shrinkIfHuge(huge, 'image/png');
		expect(out.mime).toBe('image/jpeg');
		expect(out.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
		expect(drawn).toEqual([[0, 0]]);
	});
});
