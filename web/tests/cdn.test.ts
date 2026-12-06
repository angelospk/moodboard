import { describe, expect, it } from 'vitest';
import { cdnFor, hiResUrl, imageUrl, imageUrls, thumbUrl } from '../src/lib/inspirations';

const CDN = 'https://images.example.dev';
const row = { id: 'rec123abc456def', image_path: 'photo_ab12cd34ef.png' };

describe('image CDN urls', () => {
	it('points at the CDN with the stored file path, without a token', () => {
		const pb = {} as never;
		expect(imageUrl(pb, row, 'tok', CDN)).toBe(`${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=2048`);
	});

	it('keeps the API url when no CDN is set', () => {
		const pb = { files: { getURL: (_r: unknown, name: string, q: { token: string }) => `https://api/x/${name}?token=${q.token}` } } as never;
		expect(imageUrl(pb, row, 'tok', '')).toBe('https://api/x/photo_ab12cd34ef.png?token=tok');
	});

	it('thumbUrl asks the CDN for a 480 px copy', () => {
		const url = `${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=2048`;
		expect(thumbUrl(url, CDN)).toBe(`${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=480`);
	});

	it('thumbUrl still adds ?thumb for API urls and leaves blob urls alone', () => {
		expect(thumbUrl('https://api/files/x/y/z.png?token=t', CDN)).toBe('https://api/files/x/y/z.png?token=t&thumb=480x0');
		expect(thumbUrl('blob:http://x/1', CDN)).toBe('blob:http://x/1');
		expect(thumbUrl(null, CDN)).toBeNull();
	});

	it('uses the CDN only for the production API', () => {
		expect(cdnFor({ baseURL: 'https://moodboard-api.haroldpoi.dev' })).toBe('https://images.haroldpoi.dev');
		expect(cdnFor({ baseURL: 'http://127.0.0.1:18190' })).toBe('');
	});

	it('imageUrls builds CDN urls without asking for a file token', async () => {
		const pb = {
			baseURL: 'https://moodboard-api.haroldpoi.dev',
			files: { getToken: () => Promise.reject(new Error('token endpoint down')) }
		} as never;
		const urls = await imageUrls(pb, [{ id: 'r1', image_path: 'a.png' } as never]);
		expect(urls['a.png']).toBe('https://images.haroldpoi.dev/mbinspirations/r1/a.png?w=2048');
	});

	it('hiResUrl asks for the 4096 px copy, the public board for its large copy, the API for the original', () => {
		const url = `${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=2048`;
		expect(hiResUrl(url, CDN)).toBe(`${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=4096`);
		expect(hiResUrl('https://api/api/mb/public/p1/files/i1', CDN)).toBe('https://api/api/mb/public/p1/files/i1?thumb=hi');
		expect(hiResUrl('https://api/api/files/x/y/z.png?token=t&thumb=480x0', CDN)).toBe('https://api/api/files/x/y/z.png?token=t');
		expect(hiResUrl('https://api/api/files/x/y/z.png?token=t', CDN)).toBe('https://api/api/files/x/y/z.png?token=t');
		expect(hiResUrl('blob:abc', CDN)).toBe('blob:abc');
		expect(hiResUrl(null, CDN)).toBeNull();
	});

	it('thumbUrl and hiResUrl keep the signature of a signed CDN url', () => {
		const url = `${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=2048&exp=2000000000&sig=AbC-_d`;
		expect(thumbUrl(url, CDN)).toBe(`${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=480&exp=2000000000&sig=AbC-_d`);
		expect(hiResUrl(url, CDN)).toBe(`${CDN}/mbinspirations/rec123abc456def/photo_ab12cd34ef.png?w=4096&exp=2000000000&sig=AbC-_d`);
	});

	it('imageUrls adds the signatures the server gives, asks once while they last, and keeps plain urls when it cannot', async () => {
		const asked: string[][] = [];
		const exp = Math.floor(Date.now() / 1000) + 20 * 3600;
		const pb = {
			baseURL: 'https://moodboard-api.haroldpoi.dev',
			authStore: { record: { id: 'u1' } },
			send: async (path: string, opts: { method: string; body: { ids: string[] } }) => {
				expect(path).toBe('/api/mb/images/signed');
				expect(opts.method).toBe('POST');
				asked.push(opts.body.ids);
				return { s1: `exp=${exp}&sig=SIG1` };
			}
		} as never;
		const rows = [{ id: 's1', image_path: 'a.png' }, { id: 's2', image_path: 'b.png' }] as never[];
		const urls = await imageUrls(pb, rows);
		expect(urls['a.png']).toBe(`https://images.haroldpoi.dev/mbinspirations/s1/a.png?w=2048&exp=${exp}&sig=SIG1`);
		expect(urls['b.png']).toBe('https://images.haroldpoi.dev/mbinspirations/s2/b.png?w=2048');
		await imageUrls(pb, [rows[0]]);
		expect(asked).toEqual([['s1', 's2']]);

		const down = {
			baseURL: 'https://moodboard-api.haroldpoi.dev',
			authStore: { record: { id: 'u2' } },
			send: () => Promise.reject(new Error('old server'))
		} as never;
		const plain = await imageUrls(down, [{ id: 's3', image_path: 'c.png' } as never]);
		expect(plain['c.png']).toBe('https://images.haroldpoi.dev/mbinspirations/s3/c.png?w=2048');
	});
});
