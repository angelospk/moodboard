// U2: the map loads one project's rows, and the project list gets its counts from one small request.
import type PocketBase from 'pocketbase';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { createClient } from '../src/lib/pb';
import { createInspiration, createProject, listInspirations, projectCounts, signUp } from '../src/lib/inspirations';

const URL_ = inject('pbUrl');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const png = () => new Blob([PNG], { type: 'image/png' });

let A: PocketBase;
let B: PocketBase;
let p1 = '';
let p2 = '';

async function newUser(invite: string): Promise<PocketBase> {
	const pb = createClient(URL_);
	await signUp(pb, `u${crypto.randomUUID().slice(0, 8)}@example.com`, 'password123', invite);
	return pb;
}

beforeAll(async () => {
	const admin = createClient(URL_);
	await admin.collection('_superusers').authWithPassword('admin@test.local', 'admin-password-1');
	const invite = `L${crypto.randomUUID().slice(0, 8)}`;
	await admin.collection('invites').create({ code: invite, uses_left: 2 });
	A = await newUser(invite);
	B = await newUser(invite);
	const uid = A.authStore.record!.id;
	p1 = (await createProject(A, uid, 'One')).id;
	p2 = (await createProject(A, uid, 'Two')).id;
	for (const project_id of [p1, p1, p2, null]) await createInspiration(A, uid, png(), { project_id });
	const bid = B.authStore.record!.id;
	await createInspiration(B, bid, png(), { project_id: (await createProject(B, bid, 'Other')).id });
});

describe('listInspirations by scope', () => {
	it('gives one project only', async () => {
		const rows = await listInspirations(A, p1);
		expect(rows.length).toBe(2);
		expect(rows.every((r) => r.project_id === p1)).toBe(true);
	});

	it("gives the inbox (no project) for 'none'", async () => {
		const rows = await listInspirations(A, 'none');
		expect(rows.length).toBe(1);
		expect(rows[0].project_id).toBeNull();
	});

	it("gives every image for 'all' or no scope", async () => {
		expect((await listInspirations(A, 'all')).length).toBe(4);
		expect((await listInspirations(A)).length).toBe(4);
	});

	it('takes a project id as data, not as filter syntax', async () => {
		expect(await listInspirations(A, `${p1}" || id != "`)).toEqual([]);
	});
});

describe('projectCounts', () => {
	it("counts the user's images per project, '' = inbox", async () => {
		expect(await projectCounts(A)).toEqual({ [p1]: 2, [p2]: 1, '': 1 });
	});

	it("does not count another user's images", async () => {
		const b = await projectCounts(B);
		expect(Object.values(b)).toEqual([1]);
	});
});
