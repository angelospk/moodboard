import { expect, test } from '@playwright/test';
import {
	createProject,
	createUserViaInvite,
	getMockGeminiStats,
	getRuntime,
	makePng,
	resetMockGemini,
	uploadInspiration
} from './helpers';

test('public board serves neutral thumbnail URLs and revokes access when made private', async ({ browser }) => {
	const rt = getRuntime();
	const user = await createUserViaInvite(rt, 'public');
	const project = await createProject(rt, user.token, user.id, 'Public Architecture', {
		public: true,
		description: 'Shared board E2E fixture'
	});

	const palette: Array<[number, number, number, string]> = [
		[210, 50, 50, 'brick'],
		[40, 175, 80, 'garden'],
		[45, 95, 210, 'water'],
		[190, 150, 60, 'stone']
	];
	const uploaded = await Promise.all(
		palette.map(([r, g, b, tag], idx) =>
			uploadInspiration(rt, user.token, {
				userId: user.id,
				projectId: project.id,
				png: makePng(640, 480, r, g, b, 10 + idx * 4),
				filename: `secret-original-name-${idx}.png`,
				tags: [tag],
				note: `Public note ${idx}`
			})
		)
	);

	// Verify public JSON hides stored filenames.
	const boardRes = await fetch(`${rt.pbUrl}/api/mb/public/${project.id}`);
	expect(boardRes.status).toBe(200);
	const boardJson = await boardRes.text();
	expect(boardJson).not.toContain('secret-original-name');

	// Fresh unauthenticated browser context.
	const anon = await browser.newContext({ locale: 'en-US' });
	const page = await anon.newPage();
	const publicThumbRequests: string[] = [];
	page.on('response', (res) => {
		const url = res.url();
		if (url.includes(`/api/mb/public/${project.id}/files/`)) {
			publicThumbRequests.push(`${res.status()} ${url}`);
		}
	});

	await page.addInitScript(() => {
		localStorage.setItem('moodboard:lang', 'en');
	});
	await page.goto(`${rt.webUrl}/s/${project.id}`);

	await expect(page.getByRole('heading', { name: 'Public Architecture' })).toBeVisible();
	await expect(page.locator('.node .card')).toHaveCount(uploaded.length);

	await expect.poll(() => publicThumbRequests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(1);
	for (const entry of publicThumbRequests) {
		expect(entry).toMatch(/^200 /);
		expect(entry).toMatch(/w=480|thumb=480x0/);
	}
	expect(await page.locator('.node img.hi').count()).toBe(0);

	await anon.close();

	// Turning the board private immediately revokes access.
	const patchRes = await fetch(`${rt.pbUrl}/api/collections/projects/records/${project.id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json', Authorization: user.token },
		body: JSON.stringify({ public: false })
	});
	expect(patchRes.ok).toBe(true);
	const revokedRes = await fetch(`${rt.pbUrl}/api/mb/public/${project.id}`);
	expect(revokedRes.status).toBe(404);
});

test('concepts endpoints use local mock Gemini with cost controls and cache names', async () => {
	const rt = getRuntime();
	const user = await createUserViaInvite(rt, 'concepts');
	const project = await createProject(rt, user.token, user.id, 'Concept Project');

	// Opt user into embeddings (conceptsAI accepts embed_enabled or ai_enabled without triggering
	// unrelated auto-label calls during upload).
	const optInRes = await fetch(`${rt.pbUrl}/api/collections/users/records/${user.id}`, {
		method: 'PATCH',
		headers: { 'Content-Type': 'application/json', Authorization: user.token },
		body: JSON.stringify({ embed_enabled: true })
	});
	expect(optInRes.ok).toBe(true);

	await resetMockGemini(rt);

	// 6 distinct images satisfy conceptMinImages = 6.
	const colors: Array<[number, number, number]> = [
		[220, 40, 40],
		[200, 60, 50],
		[40, 200, 70],
		[55, 180, 90],
		[40, 80, 220],
		[60, 100, 200]
	];
	for (let i = 0; i < colors.length; i++) {
		const [r, g, b] = colors[i];
		await uploadInspiration(rt, user.token, {
			userId: user.id,
			projectId: project.id,
			png: makePng(320, 240, r, g, b, 8 + i * 3),
			filename: `concept-${i}.png`,
			tags: [`c${i}`]
		});
	}

	// Wait for the real server embedding worker to process all 6 images via mock Gemini.
	await expect
		.poll(
			async () => {
				const res = await fetch(`${rt.pbUrl}/api/mb/embed/status`, {
					headers: { Authorization: user.token }
				});
				if (!res.ok) return 0;
				const status = (await res.json()) as { embedded: number; total: number; enabled: boolean };
				return status.enabled && status.total === 6 ? status.embedded : 0;
			},
			{ timeout: 30_000, intervals: [250, 500, 1000] }
		)
		.toBe(6);

	const statsAfterEmbed = await getMockGeminiStats(rt);
	expect(statsAfterEmbed.embedCalls.length).toBeGreaterThanOrEqual(6);
	expect(statsAfterEmbed.generateCalls.length).toBe(0);

	// GET /api/mb/concepts clusters from stored vectors without calling generateContent.
	const getRes = await fetch(`${rt.pbUrl}/api/mb/concepts?project=${project.id}&k=3`, {
		headers: { Authorization: user.token, 'Accept-Language': 'en' }
	});
	expect(getRes.status).toBe(200);
	const initial = (await getRes.json()) as {
		enabled: boolean;
		ai: boolean;
		groups: Array<{ key: string; name: string }>;
	};
	expect(initial.enabled).toBe(true);
	expect(initial.ai).toBe(true);
	expect(initial.groups.length).toBeGreaterThan(0);

	await resetMockGemini(rt);

	// First POST /concepts/name calls mock Gemini once with cost controls enabled.
	const nameRes1 = await fetch(`${rt.pbUrl}/api/mb/concepts/name?project=${project.id}&k=3`, {
		method: 'POST',
		headers: { Authorization: user.token, 'Accept-Language': 'en' }
	});
	expect(nameRes1.status).toBe(200);
	const named1 = (await nameRes1.json()) as {
		tokens?: number;
		groups: Array<{ key: string; name: string }>;
	};
	expect(named1.tokens).toBe(42);
	expect(named1.groups.every((g) => g.name.length > 0)).toBe(true);

	const statsAfterName1 = await getMockGeminiStats(rt);
	expect(statsAfterName1.generateCalls.length).toBe(1);
	expect(statsAfterName1.generateCalls[0].mediaResolution).toBe('MEDIA_RESOLUTION_LOW');
	expect(statsAfterName1.generateCalls[0].thinkingLevel).toBe('low');

	// Second POST /concepts/name must reuse cached concept names (no extra Gemini call).
	const nameRes2 = await fetch(`${rt.pbUrl}/api/mb/concepts/name?project=${project.id}&k=3`, {
		method: 'POST',
		headers: { Authorization: user.token, 'Accept-Language': 'en' }
	});
	expect(nameRes2.status).toBe(200);
	const named2 = (await nameRes2.json()) as {
		tokens?: number;
		groups: Array<{ key: string; name: string }>;
	};
	expect(named2.tokens ?? 0).toBe(0);
	expect(named2.groups.map((g) => g.name)).toEqual(named1.groups.map((g) => g.name));

	const statsAfterName2 = await getMockGeminiStats(rt);
	expect(statsAfterName2.generateCalls.length).toBe(1);
});
