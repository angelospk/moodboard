// suggestLabels shrinks the image before upload; the decoded bitmap must always be closed
// (an MV3 service worker keeps the memory until the bitmap is closed).
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/pb', () => ({ pb: { send: async () => ({ enabled: false }) } }));

import { suggestLabels } from '../src/lib/suggest';

afterEach(() => vi.unstubAllGlobals());

const canvas = (fail: boolean) =>
	class {
		getContext() {
			return { drawImage() {} };
		}
		async convertToBlob(): Promise<Blob> {
			if (fail) throw new Error('encode failed');
			return new Blob(['j'], { type: 'image/jpeg' });
		}
	};

describe('suggestLabels bitmap', () => {
	it('closes the decoded bitmap, also when encoding fails', async () => {
		const closed: string[] = [];
		vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
		for (const [name, fail] of [['ok', false], ['fail', true]] as const) {
			vi.stubGlobal('createImageBitmap', async () => ({ width: 10, height: 10, close: () => closed.push(name) }));
			vi.stubGlobal('OffscreenCanvas', canvas(fail));
			await suggestLabels('data:image/png;base64,AAAA');
		}
		expect(closed).toEqual(['ok', 'fail']);
	});
});
