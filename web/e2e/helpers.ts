import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import type { Page } from '@playwright/test';

export interface E2ERuntime {
	pbUrl: string;
	webUrl: string;
	mockGeminiUrl: string;
	adminToken: string;
	inviteCode: string;
	embedDim: number;
}

export function getRuntime(): E2ERuntime {
	const file = process.env.E2E_STATE_FILE;
	if (!file) throw new Error('E2E_STATE_FILE is not set; globalSetup did not run.');
	return JSON.parse(readFileSync(file, 'utf8')) as E2ERuntime;
}

function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) {
		c ^= buf[i];
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
	}
	return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const t = Buffer.from(type, 'ascii');
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length, 0);
	const crcBuf = Buffer.concat([t, data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(crc32(crcBuf), 0);
	return Buffer.concat([len, t, data, crc]);
}

/** Generate a valid RGB PNG buffer purely in Node (no external image libraries). */
export function makePng(width: number, height: number, r: number, g: number, b: number, stripe = 0): Buffer {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 2; // RGB
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;

	const rowSize = 1 + width * 3;
	const raw = Buffer.alloc(rowSize * height);
	for (let y = 0; y < height; y++) {
		const rowStart = y * rowSize;
		raw[rowStart] = 0; // filter: None
		for (let x = 0; x < width; x++) {
			const off = rowStart + 1 + x * 3;
			const accent = stripe > 0 && ((x + y) % stripe < Math.max(1, Math.floor(stripe / 4)));
			raw[off] = accent ? Math.min(255, r + 40) : r;
			raw[off + 1] = accent ? Math.min(255, g + 40) : g;
			raw[off + 2] = accent ? Math.min(255, b + 40) : b;
		}
	}

	const idat = deflateSync(raw);
	const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

export interface UserSession {
	id: string;
	email: string;
	password: string;
	token: string;
	record: Record<string, unknown>;
}

let userSeq = 0;

export async function createUserViaInvite(rt: E2ERuntime, prefix = 'e2e'): Promise<UserSession> {
	userSeq += 1;
	const email = `${prefix}-${Date.now()}-${userSeq}@e2e.local`;
	const password = 'e2e-password-123';

	const createRes = await fetch(`${rt.pbUrl}/api/collections/users/records`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({
			email,
			password,
			passwordConfirm: password,
			invite: rt.inviteCode
		})
	});
	if (!createRes.ok) {
		throw new Error(`Failed to create user via invite: ${createRes.status} ${await createRes.text()}`);
	}

	const authRes = await fetch(`${rt.pbUrl}/api/collections/users/auth-with-password`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ identity: email, password })
	});
	if (!authRes.ok) {
		throw new Error(`Failed to sign in user: ${authRes.status} ${await authRes.text()}`);
	}
	const auth = (await authRes.json()) as { token: string; record: Record<string, unknown> };
	return { id: String(auth.record.id), email, password, token: auth.token, record: auth.record };
}

export async function seedBrowserAuth(page: Page, rt: E2ERuntime, session: UserSession): Promise<void> {
	await page.addInitScript(
		({ token, record }) => {
			localStorage.setItem('moodboard:lang', 'en');
			localStorage.setItem('pocketbase_auth', JSON.stringify({ token, record }));
		},
		{ token: session.token, record: session.record }
	);
}

export async function createProject(
	rt: E2ERuntime,
	token: string,
	userId: string,
	name: string,
	extra: Record<string, unknown> = {}
): Promise<{ id: string; name: string }> {
	const res = await fetch(`${rt.pbUrl}/api/collections/projects/records`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: token },
		body: JSON.stringify({ user_id: userId, name, ...extra })
	});
	if (!res.ok) throw new Error(`Create project failed: ${res.status} ${await res.text()}`);
	return (await res.json()) as { id: string; name: string };
}

export async function uploadInspiration(
	rt: E2ERuntime,
	token: string,
	opts: {
		userId: string;
		projectId: string;
		png: Buffer;
		filename?: string;
		tags?: string[];
		note?: string;
	}
): Promise<{ id: string; image: string }> {
	const form = new FormData();
	form.set('user_id', opts.userId);
	form.set('project_id', opts.projectId);
	form.set('note', opts.note ?? '');
	form.set('tags', JSON.stringify(opts.tags ?? []));
	form.set('image', new Blob([new Uint8Array(opts.png)], { type: 'image/png' }), opts.filename ?? 'sample.png');

	const res = await fetch(`${rt.pbUrl}/api/collections/inspirations/records`, {
		method: 'POST',
		headers: { Authorization: token },
		body: form
	});
	if (!res.ok) throw new Error(`Upload inspiration failed: ${res.status} ${await res.text()}`);
	return (await res.json()) as { id: string; image: string };
}

export async function saveMapPositions(
	rt: E2ERuntime,
	token: string,
	scope: string,
	positions: Array<{ key: string; x: number; y: number }>
): Promise<void> {
	const res = await fetch(`${rt.pbUrl}/api/mb/positions`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: token },
		body: JSON.stringify({ scope, positions })
	});
	if (!res.ok) throw new Error(`Save positions failed: ${res.status} ${await res.text()}`);
}

export async function resetMockGemini(rt: E2ERuntime): Promise<void> {
	await fetch(`${rt.mockGeminiUrl}/__reset`, { method: 'POST' });
}

export interface MockGeminiStats {
	embedCalls: Array<{ path: string }>;
	generateCalls: Array<{
		path: string;
		mediaResolution?: string;
		thinkingLevel?: string;
		maxOutputTokens?: number;
		groupsRequested?: number;
	}>;
}

export async function getMockGeminiStats(rt: E2ERuntime): Promise<MockGeminiStats> {
	const res = await fetch(`${rt.mockGeminiUrl}/__stats`);
	return (await res.json()) as MockGeminiStats;
}
