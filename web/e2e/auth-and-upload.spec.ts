import { expect, test } from '@playwright/test';
import { createProject, getRuntime, makePng, uploadInspiration } from './helpers';

test('signup via invite, create project, upload image, and render on map', async ({ page }) => {
	const rt = getRuntime();
	const email = `signup-${Date.now()}@e2e.local`;
	const password = 'e2e-password-123';

	await page.addInitScript(() => {
		localStorage.setItem('moodboard:lang', 'en');
	});

	await page.goto(`${rt.webUrl}/login`);
	await page.getByRole('button', { name: 'New account' }).click();
	await page.locator('input[type="email"]').fill(email);
	await page.locator('input[type="password"]').fill(password);
	await page.locator('input[type="text"]').fill(rt.inviteCode);
	await page.locator('button.primary').click();

	await page.waitForURL((u) => u.pathname !== '/login');

	// Reuse the signed-in browser session token to create a project and upload a real PNG.
	const auth = await page.evaluate(() => {
		const raw = localStorage.getItem('pocketbase_auth');
		if (!raw) return { token: '', userId: '' };
		const parsed = JSON.parse(raw) as { token: string; record: { id: string } };
		return { token: parsed.token, userId: parsed.record.id };
	});
	expect(auth.token).toBeTruthy();
	expect(auth.userId).toBeTruthy();

	const project = await createProject(rt, auth.token, auth.userId, 'E2E Studio');
	const png = makePng(640, 480, 180, 90, 50, 16);
	const item = await uploadInspiration(rt, auth.token, {
		userId: auth.userId,
		projectId: project.id,
		png,
		filename: 'facade.png',
		tags: ['timber'],
		note: 'Warm timber facade study'
	});

	await page.goto(`${rt.webUrl}/map?project=${project.id}`);

	const card = page.locator(`.node[data-item="${item.id}"]`);
	await expect(card).toBeVisible();
	await expect(card.locator('img').first()).toHaveAttribute('src', /thumb=480x0/);
	await expect(card.locator('img').first()).toHaveAttribute('data-loaded', '1');

	// Verify session persists across a full reload.
	await page.reload();
	await expect(page.locator(`.node[data-item="${item.id}"]`)).toBeVisible();
});
