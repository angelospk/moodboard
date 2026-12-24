import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const E2E_DIR = fileURLToPath(new URL('.', import.meta.url));
const WEB_DIR = resolve(E2E_DIR, '..');
const SERVER_DIR = resolve(WEB_DIR, '..', 'server');
const BUILD_DIR = join(WEB_DIR, 'build');

export const ADMIN_EMAIL = 'admin@e2e.local';
export const ADMIN_PASSWORD = 'e2e-admin-password-1';
export const INVITE_CODE = 'E2E-INVITE';
export const EMBED_DIM = 8;

const MIME_TYPES: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.gif': 'image/gif',
	'.ico': 'image/x-icon',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2'
};

interface MockCall {
	path: string;
	mediaResolution?: string;
	thinkingLevel?: string;
	maxOutputTokens?: number;
	groupsRequested?: number;
}

function listenOnFreePort(server: Server): Promise<number> {
	return new Promise((resolvePort, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const addr = server.address();
			if (!addr || typeof addr === 'string') {
				reject(new Error('Failed to bind ephemeral port'));
				return;
			}
			resolvePort(addr.port);
		});
	});
}

async function allocateFreePort(): Promise<number> {
	const tmp = createServer();
	const port = await listenOnFreePort(tmp);
	await new Promise<void>((r) => tmp.close(() => r()));
	return port;
}

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolveBody, reject) => {
		const chunks: Buffer[] = [];
		req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
		req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

function normalizedVector(seedBytes: Buffer, dim: number): number[] {
	// Deterministic unit vector derived from content digest so identical images cluster together
	// and different images spread cleanly across the embedding space.
	const digest = createHash('sha256').update(seedBytes).digest();
	const vals: number[] = [];
	let normSq = 0;
	for (let i = 0; i < dim; i++) {
		const v = digest[i % digest.length] / 127.5 - 1;
		vals.push(v);
		normSq += v * v;
	}
	const norm = Math.sqrt(normSq) || 1;
	return vals.map((v) => v / norm);
}

function startMockGemini(): Promise<{ server: Server; url: string }> {
	let embedCalls: MockCall[] = [];
	let generateCalls: MockCall[] = [];

	const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
		const url = req.url ?? '/';
		res.setHeader('Content-Type', 'application/json');

		if (req.method === 'GET' && url === '/__stats') {
			res.writeHead(200);
			res.end(JSON.stringify({ embedCalls, generateCalls }));
			return;
		}
		if (req.method === 'POST' && url === '/__reset') {
			embedCalls = [];
			generateCalls = [];
			res.writeHead(200);
			res.end(JSON.stringify({ ok: true }));
			return;
		}

		const raw = await readBody(req);
		let body: {
			content?: { parts?: Array<{ text?: string; inline_data?: { data?: string } }> };
			contents?: Array<{ parts?: Array<{ text?: string }> }>;
			outputDimensionality?: number;
			generationConfig?: {
				mediaResolution?: string;
				maxOutputTokens?: number;
				thinkingConfig?: { thinkingLevel?: string };
			};
		} = {};
		try {
			body = raw ? JSON.parse(raw) : {};
		} catch {
			body = {};
		}

		if (url.includes(':embedContent')) {
			embedCalls.push({ path: url });
			const dim = body.outputDimensionality || EMBED_DIM;
			const parts = body.content?.parts ?? [];
			const seedChunks: Buffer[] = [];
			for (const p of parts) {
				if (p.inline_data?.data) seedChunks.push(Buffer.from(p.inline_data.data, 'base64'));
				if (p.text) seedChunks.push(Buffer.from(p.text, 'utf8'));
			}
			const values = normalizedVector(Buffer.concat(seedChunks), dim);
			res.writeHead(200);
			res.end(JSON.stringify({ embedding: { values } }));
			return;
		}

		if (url.includes(':generateContent')) {
			const groupNums = new Set<number>();
			for (const content of body.contents ?? []) {
				for (const part of content.parts ?? []) {
					if (!part.text) continue;
					for (const m of part.text.matchAll(/Group\s+(\d+)\s*:/gi)) {
						groupNums.add(Number(m[1]));
					}
				}
			}
			const count = groupNums.size || 1;
			generateCalls.push({
				path: url,
				mediaResolution: body.generationConfig?.mediaResolution,
				thinkingLevel: body.generationConfig?.thinkingConfig?.thinkingLevel,
				maxOutputTokens: body.generationConfig?.maxOutputTokens,
				groupsRequested: count
			});
			const answer = Array.from({ length: count }, (_, idx) => ({
				group: idx + 1,
				name: `Cluster ${idx + 1}`,
				why: `Shared visual tone for group ${idx + 1}.`
			}));
			res.writeHead(200);
			res.end(
				JSON.stringify({
					candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }],
					usageMetadata: { totalTokenCount: 42 }
				})
			);
			return;
		}

		res.writeHead(404);
		res.end(JSON.stringify({ error: { message: `Unhandled mock Gemini route: ${url}` } }));
	});

	return listenOnFreePort(server).then((port) => ({ server, url: `http://127.0.0.1:${port}` }));
}

function startStaticWebServer(rootDir: string): Promise<{ server: Server; url: string }> {
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
		const safePath = normalize(decodeURIComponent(reqUrl.pathname)).replace(/^(\.\.(\/|\\|$))+/, '');
		let filePath = join(rootDir, safePath);

		if (!filePath.startsWith(rootDir)) {
			res.writeHead(403);
			res.end('Forbidden');
			return;
		}

		if (existsSync(filePath) && statSync(filePath).isDirectory()) {
			filePath = join(filePath, 'index.html');
		}
		if (!existsSync(filePath) || !statSync(filePath).isFile()) {
			// Static SPA fallback for deep links (/map, /login, /s/<id>).
			filePath = join(rootDir, 'index.html');
		}

		const ext = extname(filePath).toLowerCase();
		res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
		res.setHeader('Cache-Control', 'no-store');
		res.writeHead(200);
		res.end(readFileSync(filePath));
	});

	return listenOnFreePort(server).then((port) => ({ server, url: `http://127.0.0.1:${port}` }));
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`${url}/api/health`);
			if (res.ok) return;
		} catch {
			// server starting
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error(`PocketBase did not become healthy at ${url} within ${timeoutMs}ms`);
}

function closeServer(server: Server | undefined): Promise<void> {
	if (!server) return Promise.resolve();
	return new Promise((resolveClose) => {
		server.close(() => resolveClose());
		server.closeAllConnections?.();
	});
}

async function stopProcess(proc: ChildProcess | undefined): Promise<void> {
	if (!proc || proc.exitCode !== null || proc.killed) return;
	await new Promise<void>((resolveStop) => {
		const timer = setTimeout(() => {
			try {
				proc.kill('SIGKILL');
			} catch {
				// already exited
			}
			resolveStop();
		}, 5_000);
		proc.once('exit', () => {
			clearTimeout(timer);
			resolveStop();
		});
		try {
			proc.kill('SIGTERM');
		} catch {
			clearTimeout(timer);
			resolveStop();
		}
	});
}

export default async function globalSetup() {
	const tmpDir = mkdtempSync(join(tmpdir(), 'mb-e2e-'));
	const dataDir = join(tmpDir, 'data');
	const binPath = join(tmpDir, 'moodboard');
	const stateFile = join(tmpDir, 'runtime.json');

	let pbProc: ChildProcess | undefined;
	let mockGemini: Server | undefined;
	let webServer: Server | undefined;
	let cleaned = false;

	const cleanup = async () => {
		if (cleaned) return;
		cleaned = true;
		await stopProcess(pbProc);
		await Promise.all([closeServer(mockGemini), closeServer(webServer)]);
		rmSync(tmpDir, { recursive: true, force: true });
	};

	const onSignal = () => {
		void cleanup().finally(() => process.exit(1));
	};
	process.once('SIGINT', onSignal);
	process.once('SIGTERM', onSignal);

	try {
		const gemini = await startMockGemini();
		mockGemini = gemini.server;

		execFileSync('go', ['build', '-o', binPath, '.'], { cwd: SERVER_DIR, stdio: 'inherit' });
		execFileSync(binPath, ['superuser', 'upsert', ADMIN_EMAIL, ADMIN_PASSWORD, '--dir', dataDir], {
			stdio: 'pipe'
		});

		const pbPort = await allocateFreePort();
		const pbUrl = `http://127.0.0.1:${pbPort}`;

		pbProc = spawn(binPath, ['serve', '--http', `127.0.0.1:${pbPort}`, '--dir', dataDir], {
			env: {
				...process.env,
				GEMINI_API_KEY: 'e2e-fake-gemini-key',
				MB_AI_MODEL: 'gemini-e2e',
				MB_AI_BASE_URL: gemini.url,
				MB_AI_DAILY_LIMIT: '500',
				MB_EMBED_MODEL: 'embed-e2e',
				MB_EMBED_BASE_URL: gemini.url,
				MB_EMBED_DIM: String(EMBED_DIM),
				MB_EMBED_DAILY_LIMIT: '500'
			},
			stdio: ['ignore', 'pipe', 'pipe']
		});

		const pbLogs: string[] = [];
		const recordLog = (chunk: Buffer) => {
			pbLogs.push(chunk.toString('utf8'));
			if (pbLogs.length > 50) pbLogs.shift();
		};
		pbProc.stdout?.on('data', recordLog);
		pbProc.stderr?.on('data', recordLog);
		pbProc.once('exit', (code, signal) => {
			pbLogs.push(`[pocketbase exited code=${code} signal=${signal}]`);
		});

		try {
			await waitForHealth(pbUrl);
		} catch (err) {
			throw new Error(`${err instanceof Error ? err.message : String(err)}\nPocketBase logs:\n${pbLogs.join('')}`);
		}

		// Disable rate limits for E2E bursts and seed a reusable invite code.
		const adminAuthRes = await fetch(`${pbUrl}/api/collections/_superusers/auth-with-password`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ identity: ADMIN_EMAIL, password: ADMIN_PASSWORD })
		});
		if (!adminAuthRes.ok) {
			throw new Error(`Superuser auth failed: ${adminAuthRes.status} ${await adminAuthRes.text()}`);
		}
		const adminAuth = (await adminAuthRes.json()) as { token: string };

		const settingsRes = await fetch(`${pbUrl}/api/settings`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', Authorization: adminAuth.token },
			body: JSON.stringify({ rateLimits: { enabled: false } })
		});
		if (!settingsRes.ok) {
			throw new Error(`Disabling rate limits failed: ${settingsRes.status} ${await settingsRes.text()}`);
		}

		const inviteRes = await fetch(`${pbUrl}/api/collections/invites/records`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: adminAuth.token },
			body: JSON.stringify({ code: INVITE_CODE, uses_left: 100 })
		});
		if (!inviteRes.ok) {
			throw new Error(`Creating invite failed: ${inviteRes.status} ${await inviteRes.text()}`);
		}

		// Build the static SvelteKit app targeting the ephemeral local PocketBase instance.
		execFileSync('npm', ['run', 'build'], {
			cwd: WEB_DIR,
			env: { ...process.env, PB_URL: pbUrl, VITE_IMAGE_CDN: '' },
			stdio: 'inherit'
		});

		const web = await startStaticWebServer(BUILD_DIR);
		webServer = web.server;

		const runtime = {
			pbUrl,
			webUrl: web.url,
			mockGeminiUrl: gemini.url,
			adminToken: adminAuth.token,
			inviteCode: INVITE_CODE,
			embedDim: EMBED_DIM
		};
		writeFileSync(stateFile, JSON.stringify(runtime), 'utf8');
		process.env.E2E_STATE_FILE = stateFile;

		return async () => {
			process.off('SIGINT', onSignal);
			process.off('SIGTERM', onSignal);
			await cleanup();
		};
	} catch (err) {
		process.off('SIGINT', onSignal);
		process.off('SIGTERM', onSignal);
		await cleanup();
		throw err;
	}
}
