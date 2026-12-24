import { expect, test } from '@playwright/test';
import {
	createProject,
	createUserViaInvite,
	getRuntime,
	makePng,
	saveMapPositions,
	seedBrowserAuth,
	uploadInspiration
} from './helpers';

const HI_MAX_MOUNTED = 28;
const CARD_COUNT = 36;

test('map keeps thumbnails on overview, bounds hi-res LRU on zoom-in, and clears on zoom-out', async ({ page }) => {
	const rt = getRuntime();
	const user = await createUserViaInvite(rt, 'map-opt');
	const project = await createProject(rt, user.token, user.id, 'Optimization Board');

	// Upload 36 distinct PNG images (> HI_MAX_MOUNTED = 28) in batches to keep setup fast.
	const items: Array<{ id: string; image: string }> = [];
	const batchSize = 6;
	for (let base = 0; base < CARD_COUNT; base += batchSize) {
		const batch = Array.from({ length: Math.min(batchSize, CARD_COUNT - base) }, (_, offset) => {
			const i = base + offset;
			const png = makePng(640, 480, (i * 37) % 256, (i * 67 + 40) % 256, (i * 97 + 90) % 256, 12 + (i % 10));
			return uploadInspiration(rt, user.token, {
				userId: user.id,
				projectId: project.id,
				png,
				filename: `card-${i}.png`,
				tags: ['grid']
			});
		});
		items.push(...(await Promise.all(batch)));
	}

	// Deterministic 6×6 grid layout so pan/zoom reliably covers every card.
	const cols = 6;
	const spacing = 290;
	await saveMapPositions(
		rt,
		user.token,
		project.id,
		items.map((item, idx) => ({
			key: `i:${item.id}`,
			x: (idx % cols) * spacing,
			y: Math.floor(idx / cols) * spacing
		}))
	);

	// Track all image file requests made to PocketBase.
	const inFlight = new Set<string>();
	const failedFileUrls: string[] = [];
	const seenFileUrls: string[] = [];
	let maxInFlight = 0;

	const isImageFile = (url: string) => url.includes('/api/files/') && !url.endsWith('/api/files/token');

	page.on('request', (req) => {
		const url = req.url();
		if (!isImageFile(url)) return;
		seenFileUrls.push(url);
		inFlight.add(url);
		if (inFlight.size > maxInFlight) maxInFlight = inFlight.size;
	});
	page.on('requestfinished', (req) => {
		inFlight.delete(req.url());
	});
	page.on('requestfailed', (req) => {
		const url = req.url();
		inFlight.delete(url);
		if (isImageFile(url)) failedFileUrls.push(url);
	});
	page.on('response', (res) => {
		const url = res.url();
		if (isImageFile(url) && res.status() >= 400) {
			failedFileUrls.push(`${res.status()} ${url}`);
		}
	});

	await seedBrowserAuth(page, rt, user);
	await page.goto(`${rt.webUrl}/map?project=${project.id}`);

	// All 36 cards render on the board.
	const cards = page.locator('.node .card');
	await expect(cards).toHaveCount(CARD_COUNT);

	// Wait until thumbnails load and no file requests remain hanging.
	await expect.poll(() => inFlight.size, { timeout: 20_000 }).toBe(0);
	await expect
		.poll(() => seenFileUrls.filter((u) => u.includes('thumb=480x0')).length, { timeout: 20_000 })
		.toBeGreaterThanOrEqual(1);

	expect(failedFileUrls).toEqual([]);
	// Initial overview must stay strictly on lightweight 480px thumbnails — zero full-res requests.
	const fullResOnOverview = seenFileUrls.filter((u) => !u.includes('thumb=480x0'));
	expect(fullResOnOverview).toEqual([]);
	expect(await page.locator('.node img.hi').count()).toBe(0);
	// Browser's page.on('request') observes queued <img> elements as well as preloadShapes fetches;
	// verify every overview request succeeded cleanly as a thumbnail with none left hanging.
	expect(seenFileUrls.length).toBeGreaterThan(0);
	expect(maxInFlight).toBeGreaterThan(0);

	const stage = page.locator('.stage');
	const box = await stage.boundingBox();
	expect(box).not.toBeNull();
	const cx = box!.x + box!.width / 2;
	const cy = box!.y + box!.height / 2;

	// Zoom in with wheel so cardWidth crosses the sharp threshold (> 360px with userZoomed).
	await page.mouse.move(cx, cy);
	await page.mouse.wheel(0, -500);
	await page.mouse.wheel(0, -350);

	// Wait for sharp debounce (200ms) + bounds throttle (120ms) to mount hi-res images.
	await expect.poll(async () => page.locator('.node img.hi').count(), { timeout: 10_000 }).toBeGreaterThan(0);

	// Pan across the grid to visit all 36 cards while zoomed in; LRU cap must hold at all times.
	let maxHiMounted = 0;
	const sampleHi = async () => {
		const count = await page.locator('.node img.hi').count();
		if (count > maxHiMounted) maxHiMounted = count;
		expect(count).toBeLessThanOrEqual(HI_MAX_MOUNTED);
	};

	const dragBy = async (dx: number, dy: number) => {
		await page.mouse.move(cx, cy);
		await page.mouse.down();
		await page.mouse.move(cx + dx, cy + dy, { steps: 6 });
		await page.mouse.up();
		// Allow quantized bounds throttle (120ms) to evaluate the new viewport.
		await page.waitForTimeout(300);
		await sampleHi();
	};

	await sampleHi();
	await dragBy(420, 320);
	await dragBy(-840, 0);
	await dragBy(0, -640);
	await dragBy(840, 0);
	await dragBy(-420, 320);

	// Even after traversing all 36 cards, mounted hi-res overlays never exceeded HI_MAX_MOUNTED (28).
	expect(maxHiMounted).toBeGreaterThan(0);
	expect(maxHiMounted).toBeLessThanOrEqual(HI_MAX_MOUNTED);

	// Zoom all the way back out (k <= 1.05, cardWidth <= 360) and confirm hi-res overlays clear.
	await page.mouse.move(cx, cy);
	for (let i = 0; i < 6; i++) {
		await page.mouse.wheel(0, 700);
	}
	await expect.poll(async () => page.locator('.node img.hi').count(), { timeout: 10_000 }).toBe(0);

	// All requests triggered during zoom/pan should settle cleanly with no hangs or failures.
	await expect.poll(() => inFlight.size, { timeout: 20_000 }).toBe(0);
	expect(failedFileUrls).toEqual([]);
});
