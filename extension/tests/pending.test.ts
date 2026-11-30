// Pending capture storage: session first, local as fallback, and the huge-image shrink.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearPending, getPending, setPending, type PendingCapture } from '../src/lib/pending';

function area(failSet = false) {
	const data: Record<string, unknown> = {};
	return {
		data,
		set: vi.fn(async (o: Record<string, unknown>) => {
			if (failSet) throw new Error('QUOTA_BYTES quota exceeded');
			Object.assign(data, o);
		}),
		get: vi.fn(async (k: string) => (k in data ? { [k]: data[k] } : {})),
		remove: vi.fn(async (k: string) => {
			delete data[k];
		})
	};
}

const cap: PendingCapture = { dataUrl: 'data:image/png;base64,AAAA', mime: 'image/png', sourceUrl: 'https://x.gr/a', sourceTitle: 'A' };

let session: ReturnType<typeof area>;
let local: ReturnType<typeof area>;
function install(failSession = false) {
	session = area(failSession);
	local = area();
	vi.stubGlobal('browser', { storage: { session, local } });
}
afterEach(() => vi.unstubAllGlobals());

describe('pending capture', () => {
	beforeEach(() => install());

	it('stores in session and removes a stale local copy', async () => {
		local.data.pendingCapture = { old: true };
		await setPending(cap);
		expect(session.data.pendingCapture).toEqual(cap);
		expect(local.data.pendingCapture).toBeUndefined();
		expect(await getPending()).toEqual(cap);
	});

	it('falls back to local when the session quota throws', async () => {
		install(true);
		await setPending(cap);
		expect(local.data.pendingCapture).toEqual(cap);
		expect(await getPending()).toEqual(cap);
	});

	it('returns null when nothing is stored and after clear', async () => {
		expect(await getPending()).toBeNull();
		await setPending(cap);
		await clearPending();
		expect(await getPending()).toBeNull();
	});

	it('keeps an error capture without a data URL untouched', async () => {
		const err: PendingCapture = { dataUrl: '', mime: '', sourceUrl: null, sourceTitle: null, error: 'boom' };
		await setPending(err);
		expect(await getPending()).toEqual(err);
	});
});
