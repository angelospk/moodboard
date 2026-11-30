// msg(): readable text from a PocketBase error. pb.ts reads browser.storage at import, so stub it first.
import { beforeAll, describe, expect, it, vi } from 'vitest';

let msg: (e: unknown) => string;
beforeAll(async () => {
	vi.stubGlobal('browser', { storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } } });
	({ msg } = await import('../src/lib/pb'));
});

describe('msg', () => {
	it('shows the first field error as "field: message"', () => {
		expect(msg({ response: { message: 'x', data: { email: { message: 'taken' } } } })).toBe('email: taken');
	});
	it('falls back to the response message, then the error message, then the generic text', () => {
		expect(msg({ response: { message: 'Not allowed', data: {} } })).toBe('Not allowed');
		expect(msg({ message: 'network down' })).toBe('network down');
		expect(msg({})).toBeTruthy();
	});
});
