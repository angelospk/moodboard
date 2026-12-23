<script lang="ts">
	import { LOCALES, LOCALE_NAMES, getLocale, setLocale, t, type Locale } from '@/lib/i18n';
	import { onMount } from 'svelte';
	import type { AuthRecord } from 'pocketbase';
	import { msg, pb, ready } from '@/lib/pb';
	import { clearPending, getPending, type CaptureResult, type PendingCapture } from '@/lib/pending';
	import TagInput from '@shared/TagInput.svelte';
	import ProjectPick from '@shared/ProjectPick.svelte';
	import { IMAGE_EXT, editorHref, newRowForm, recentProject } from '@shared/save';
	import { suggestLabels } from '@/lib/suggest';
	import { normalizeMime, type Level, type LevelRow, type Project } from '@/lib/types';

	const WEB_URL = import.meta.env.WXT_WEB_URL;

	let user = $state<AuthRecord | null>(null);
	let booting = $state(true);
	let updateAvailable = $state(false);

	let email = $state('');
	let password = $state('');
	let invite = $state('');
	let authBusy = $state(false);
	let authError = $state('');

	let pending = $state<PendingCapture | null>(null);
	let projects = $state<Project[]>([]);
	let projectId = $state('');
	let creatingProject = $state(false);
	let newProjectName = $state('');
	let note = $state('');
	let tags = $state<string[]>([]);
	let tagSuggestions = $state<string[]>([]);
	let levels = $state<LevelRow[]>([]);
	let level = $state<Level | ''>('');
	let saving = $state(false);
	let errorMessage = $state('');
	let savedId = $state('');
	let savedProject = $state('');

	onMount(() => {
		let unsubscribe = () => {};
		void (async () => {
			await ready();
			// Drop expired tokens immediately; check non-expired tokens in the background so the UI
			// opens without waiting for a round trip. Only a 401 for the same session signs out.
			if (pb.authStore.record && !pb.authStore.isValid) pb.authStore.clear();
			else if (pb.authStore.record) {
				const token = pb.authStore.token;
				void pb.send<{ token: string; record: AuthRecord }>('/api/collections/users/auth-refresh', {
					method: 'POST',
					headers: { Authorization: token },
				})
					.then((r) => {
						if (pb.authStore.token === token) pb.authStore.save(r.token, r.record);
					})
					.catch((error) => {
						if (pb.authStore.token === token && (error as { status?: number }).status === 401) {
							pb.authStore.clear();
						}
					});
			}
			user = pb.authStore.record;
			booting = false;
			unsubscribe = pb.authStore.onChange(() => {
				const prevId = user?.id;
				user = pb.authStore.record;
				if (user && user.id !== prevId) void refresh();
			});
			if (user) void refresh();
		})();
		void checkVersion();
		return () => unsubscribe();
	});

	/** The files on disk change after an update, but the running manifest keeps the old version. */
	async function checkVersion() {
		try {
			const response = await fetch(browser.runtime.getURL('/version.json'), { cache: 'no-store' });
			if (!response.ok) return;
			const data = (await response.json()) as { version?: string };
			updateAvailable = !!data.version && data.version !== browser.runtime.getManifest().version;
		} catch {
			updateAvailable = false;
		}
	}

	function restart() {
		browser.runtime.reload();
	}

	let levelsReady: Promise<void> = Promise.resolve();

	async function refresh() {
		pending = await getPending();
		levelsReady = loadLevels();
		void prefill();
		await Promise.all([loadProjects(), levelsReady, loadUserTags()]);
	}

	let prefilling = $state(false);
	let prefillRun = 0;

	/** Fill level and tags from the AI (when the user switched it on). Never overwrites what the user already set. */
	async function prefill() {
		const current = pending;
		if (!current?.dataUrl || current.error) return;
		const run = ++prefillRun;
		prefilling = true;
		try {
			const s = await suggestLabels(current.dataUrl);
			if (!s || pending !== current) return; // off, failed, or another capture is open now
			await levelsReady;
			if (pending !== current) return;
			if (!level && levels.some((l) => l.id === s.level)) level = s.level as Level;
			if (!tags.length) tags = s.tags;
		} finally {
			if (run === prefillRun) prefilling = false;
		}
	}

	async function loadUserTags() {
		try {
			const rows = await pb.send<string[]>('/api/mb/tags', { method: 'GET' });
			tagSuggestions = Array.isArray(rows) ? rows : [];
		} catch {
			tagSuggestions = [];
		}
	}

	async function loadLevels() {
		try {
			const rows = await pb.collection('levels').getFullList({ sort: 'position,created_at' });
			levels = rows.map((row) => ({ id: row.id, name: row.name ?? '' }));
			if (level && !levels.some((l) => l.id === level)) level = '';
		} catch {
			levels = [];
		}
	}

	async function loadProjects() {
		try {
			const rows = await pb.collection('projects').getFullList({ sort: 'name' });
			projects = rows.map((row) => ({
				id: row.id,
				name: row.name ?? '',
				description: row.description ?? '',
				created_at: row.created_at,
				archived: !!row.archived,
			}));
			if (!projectId) projectId = await recentProjectId(rows);
		} catch (error) {
			errorMessage = msg(error);
		}
	}

	/** The project the user worked in last: the newer of (project of the latest image, newest project),
	 *  skipping archived ones. Empty when there is none. */
	async function recentProjectId(rows: { id: string; created_at?: string; archived?: boolean }[]) {
		type Newest = { project_id?: string | null; created_at?: string };
		let last: Newest | null = null;
		try {
			const page = await pb
				.collection('inspirations')
				.getList(1, 1, { sort: '-created_at', fields: 'project_id,created_at' });
			last = (page.items[0] as Newest | undefined) ?? null;
		} catch {
			// no images yet or offline: the newest project stands
		}
		return recentProject(rows, last);
	}

	async function signIn() {
		authBusy = true;
		authError = '';
		try {
			await pb.collection('users').authWithPassword(email, password);
		} catch (error) {
			authError = msg(error);
		} finally {
			authBusy = false;
		}
	}

	async function signUp() {
		authBusy = true;
		authError = '';
		try {
			await pb
				.collection('users')
				.create({ email, password, passwordConfirm: password, invite: invite.trim() });
			await pb.collection('users').authWithPassword(email, password);
		} catch (error) {
			authError = msg(error);
		} finally {
			authBusy = false;
		}
	}

	async function signOut() {
		pb.authStore.clear();
		user = null;
	}

	async function createProject() {
		const name = newProjectName.trim();
		if (!name) return;
		const userId = pb.authStore.record?.id;
		if (!userId) return;
		try {
			const row = await pb
				.collection('projects')
				.create({ user_id: userId, name, description: '' });
			const created: Project = {
				id: row.id,
				name: row.name ?? name,
				description: row.description ?? '',
				created_at: row.created_at,
			};
			projects = [...projects, created].sort((a, b) => a.name.localeCompare(b.name));
			projectId = created.id;
			creatingProject = false;
			newProjectName = '';
		} catch (error) {
			errorMessage = msg(error);
		}
	}

	async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
		const response = await fetch(dataUrl);
		return response.blob();
	}

	async function save() {
		if (!user || !pending?.dataUrl) return;
		errorMessage = '';
		savedId = '';
		savedProject = '';

		const mime = normalizeMime(pending.mime).startsWith('image/')
			? normalizeMime(pending.mime)
			: normalizeMime((await dataUrlToBlob(pending.dataUrl)).type);
		if (!IMAGE_EXT[mime]) {
			errorMessage = t('popup.unsupportedType');
			return;
		}

		saving = true;
		try {
			const blob = await dataUrlToBlob(pending.dataUrl);
			const form = newRowForm(
				{
					user_id: pb.authStore.record!.id,
					project_id: projectId || null,
					note,
					tags,
					level: level || null,
					source_url: pending.sourceUrl ?? null,
					source_title: pending.sourceTitle ?? null,
					image_url: pending.imageUrl ?? null,
				},
				blob,
				mime,
			);
			const record = await pb.collection('inspirations').create(form);
			savedId = record.id;
			savedProject = record.project_id ?? '';
			await clearPending();
			pending = null;
		} catch (error) {
			errorMessage = msg(error);
		} finally {
			saving = false;
		}
	}

	async function captureActiveTab() {
		errorMessage = '';
		const response = (await browser.runtime.sendMessage({
			type: 'capture-active-tab',
		})) as CaptureResult | undefined;
		pending = await getPending();
		if (!pending && response && !response.ok) {
			errorMessage = response.error ?? t('popup.screenshotFailed');
		}
		void prefill();
	}

	function resetCapture() {
		void clearPending();
		pending = null;
		note = '';
		tags = [];
		level = '';
		projectId = '';
		void recentProjectId(projects).then((id) => {
			if (!projectId) projectId = id;
		});
		errorMessage = '';
		savedId = '';
		savedProject = '';
		creatingProject = false;
		newProjectName = '';
	}
</script>

{#if updateAvailable}
	<div class="banner">
		<span>{t('popup.update')}</span>
		<button type="button" class="banner-button" onclick={restart}>{t('popup.restart')}</button>
	</div>
{/if}

<main>
	<header class="top">
		<h1>Moodboard</h1>
		<select
			class="lang"
			value={getLocale()}
			aria-label={t('popup.language')}
			onchange={(e) => void setLocale(e.currentTarget.value as Locale)}
		>
			{#each LOCALES as l (l)}<option value={l}>{LOCALE_NAMES[l]}</option>{/each}
		</select>
	</header>

	{#if booting}
		<p class="muted">{t('popup.loading')}</p>
	{:else if !user}
		<form class="stack" onsubmit={(event) => { event.preventDefault(); void signIn(); }}>
			<label>Email
				<input type="email" bind:value={email} autocomplete="username" required />
			</label>
			<label>{t('popup.password')}
				<input type="password" bind:value={password} autocomplete="current-password" required />
			</label>
			<label>{t('popup.invite')}
				<input type="text" bind:value={invite} autocomplete="off" />
			</label>
			<div class="row">
				<button type="submit" disabled={authBusy}>{t('popup.signIn')}</button>
				<button
					type="button"
					class="secondary"
					disabled={authBusy}
					onclick={() => void signUp()}
				>{t('popup.signUp')}</button>
			</div>
			{#if authError}<p class="error">{authError}</p>{/if}
		</form>
	{:else}
		<div class="row between user">
			<span class="muted ellipsis">{user.email}</span>
			<button type="button" class="link" onclick={() => void signOut()}>{t('popup.signOut')}</button>
		</div>

		{#if savedId}
			<p class="success">
				{t('popup.saved')}
				<a href={`${WEB_URL}${editorHref({ id: savedId, project_id: savedProject })}`} target="_blank" rel="noreferrer">{t('popup.open')}</a>
			</p>
			<button type="button" class="secondary" onclick={resetCapture}>{t('popup.again')}</button>
		{:else if pending}
			{#if pending.error}
				<p class="error">{pending.error}</p>
				<button type="button" class="secondary" onclick={resetCapture}>{t('popup.close')}</button>
			{:else}
				<img class="preview" src={pending.dataUrl} alt={t('popup.preview')} />
				{#if pending.sourceTitle}<p class="muted ellipsis">{pending.sourceTitle}</p>{/if}

				<div class="stack">
					<ProjectPick
						{projects}
						bind:value={projectId}
						labels={{ project: t('popup.project'), inbox: t('popup.inbox'), change: t('popup.change') }}
					/>
					{#if creatingProject}
						<div class="row">
							<input placeholder={t('popup.projectName')} bind:value={newProjectName} />
							<button type="button" onclick={() => void createProject()}>{t('popup.add')}</button>
						</div>
					{:else}
						<button type="button" class="link left" onclick={() => (creatingProject = true)}>
							{t('popup.newProject')}
						</button>
					{/if}

					<label>{t('popup.note')}
						<textarea rows="3" bind:value={note}></textarea>
					</label>

					{#if prefilling}<p class="muted">✦ {t('popup.aiFilling')}</p>{/if}

					<div class="field">
						<span class="field-label">Tags</span>
						<TagInput
								bind:tags
								suggestions={tagSuggestions}
								placeholder={t('popup.tagsPlaceholder')}
								removeLabel={(tag) => t('tags.remove', { tag })}
							/>
					</div>

					<label>{t('popup.level')}
						<select bind:value={level}>
							<option value="">—</option>
							{#each levels as item (item.id)}
								<option value={item.id}>{item.name}</option>
							{/each}
						</select>
					</label>

					<div class="row">
						<button type="button" disabled={saving} onclick={() => void save()}>
							{saving ? t('popup.saving') : t('popup.save')}
						</button>
						<button type="button" class="secondary" disabled={saving} onclick={resetCapture}>
							{t('popup.cancel')}
						</button>
					</div>
					{#if errorMessage}<p class="error">{errorMessage}</p>{/if}
				</div>
			{/if}
		{:else}
			<div class="stack">
				<p class="muted">{t('popup.hint', { menu: t('menu.saveImage') })}</p>
				<button type="button" onclick={() => void captureActiveTab()}>
					{t('popup.screenshot')}
				</button>
				<a href={WEB_URL} target="_blank" rel="noreferrer">{t('popup.openApp')}</a>
				{#if errorMessage}<p class="error">{errorMessage}</p>{/if}
			</div>
		{/if}
	{/if}
</main>

<style>
	.top {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
	}
	.lang {
		width: auto;
		font-size: 0.8rem;
		padding: 2px 6px;
	}
	.banner {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 6px 14px;
		background: #eef4f4;
		border-bottom: 1px solid #cfdedf;
		font-size: 0.8rem;
		color: #1b5e64;
	}
	.banner-button {
		font: inherit;
		padding: 4px 10px;
		border-radius: 6px;
		border: 1px solid #1b5e64;
		background: #1b5e64;
		color: #fff;
		cursor: pointer;
	}
	main {
		width: 360px;
		padding: 14px;
		box-sizing: border-box;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	h1 {
		font-size: 1.05rem;
		margin: 0;
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.row {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.row.between {
		justify-content: space-between;
	}
	.user {
		font-size: 0.82rem;
	}
	label {
		display: flex;
		flex-direction: column;
		gap: 3px;
		font-size: 0.8rem;
	}
	.field {
		display: flex;
		flex-direction: column;
		gap: 3px;
		font-size: 0.8rem;
	}
	.field-label {
		color: inherit;
	}
	input,
	select,
	textarea {
		font: inherit;
		padding: 6px 8px;
		border: 1px solid #cfcfcf;
		border-radius: 6px;
		background: #fff;
		color: #171717;
		box-sizing: border-box;
		width: 100%;
	}
	textarea {
		resize: vertical;
	}
	button {
		font: inherit;
		padding: 7px 12px;
		border-radius: 6px;
		border: 1px solid #1b5e64;
		background: #1b5e64;
		color: #fff;
		cursor: pointer;
	}
	button:disabled {
		opacity: 0.6;
		cursor: default;
	}
	button.secondary {
		background: #fff;
		color: #1b5e64;
	}
	button.link {
		border: none;
		background: none;
		color: #1b5e64;
		padding: 0;
		touch-action: manipulation;
	}
	button.link.left {
		align-self: flex-start;
		text-align: left;
	}
	a {
		color: #1b5e64;
	}
	.preview {
		width: 100%;
		max-height: 190px;
		object-fit: contain;
		border-radius: 6px;
		background: #f2f2f2;
	}
	.muted {
		color: #6b6b6b;
		margin: 0;
	}
	.ellipsis {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.error {
		color: #a52626;
		margin: 0;
		font-size: 0.8rem;
	}
	.success {
		color: #1b5e64;
		margin: 0;
		font-size: 0.85rem;
	}
</style>
