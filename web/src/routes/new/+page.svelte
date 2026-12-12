<script lang="ts">
	import { t } from '#lib/i18n.js';
	import { goto } from '$app/navigation';
	import { onMount, untrack } from 'svelte';
	import type { Level } from '#lib/types.js';
	import { levelStore } from '#lib/levels.svelte.js';
	import { checkImage, createInspiration } from '#lib/inspirations.js';
	import { editorHref } from '#lib/shared/save.js';
	import TagInput from '#lib/shared/TagInput.svelte';
	import ProjectPick from '#lib/shared/ProjectPick.svelte';
	import { suggestLabels } from '#lib/suggest.js';
	import type { PageProps } from './$types';

	// The one save form of the web app (the extension popup uses the same rules and parts). After the
	// save the image opens in the editor: the side panel on its project's map.
	let { data }: PageProps = $props();

	let file = $state<File | null>(null);
	let preview = $state('');
	/** Starts at the most recent project; '' = the Inbox. */
	let projectId = $state(untrack(() => data.projectId));
	let note = $state('');
	let tags = $state<string[]>([]);
	let level = $state<Level | ''>('');
	let busy = $state(false);
	let error = $state('');
	let form = $state<HTMLFormElement | null>(null);

	let aiBusy = $state(false);
	let aiRun = 0;

	/** AI prefill (when the user switched it on): never overwrites what the user already set. */
	async function prefill(f: File) {
		const run = ++aiRun;
		aiBusy = true;
		try {
			const s = await suggestLabels(data.pb, f);
			if (!s || file !== f) return;
			if (!level && levelStore.list.some((l) => l.id === s.level)) level = s.level as Level;
			if (!tags.length) tags = s.tags;
		} finally {
			if (run === aiRun) aiBusy = false;
		}
	}

	function accept(f: File | null) {
		error = '';
		if (!f) return;
		try {
			checkImage(f, true);
		} catch (e) {
			error = e instanceof Error ? e.message : t('new.unsupported');
			return;
		}
		file = f;
		if (preview) URL.revokeObjectURL(preview);
		preview = URL.createObjectURL(f);
		void prefill(f);
	}

	function onDrop(e: DragEvent) {
		e.preventDefault();
		const dt = e.dataTransfer;
		if (!dt) return;
		accept(dt.files?.[0] ?? Array.from(dt.items).find((i) => i.kind === 'file')?.getAsFile() ?? null);
	}

	onMount(() => {
		function onPaste(e: ClipboardEvent) {
			const item = Array.from(e.clipboardData?.items ?? []).find((i) => i.kind === 'file' && i.type.startsWith('image/'));
			const f = item?.getAsFile();
			if (!f) return;
			e.preventDefault();
			accept(f);
		}
		window.addEventListener('paste', onPaste);
		return () => {
			window.removeEventListener('paste', onPaste);
			if (preview) URL.revokeObjectURL(preview);
		};
	});

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (!file || busy) return;
		if (!data.user) return void (error = t('new.noUser'));
		busy = true;
		error = '';
		try {
			const row = await createInspiration(data.pb, data.user.id, file, { project_id: projectId || null, note, tags, level: level || null });
			await goto(editorHref(row));
		} catch (e) {
			error = e instanceof Error ? e.message : t('new.saveFailed');
		} finally {
			busy = false;
		}
	}

	/** Enter in the note saves; Shift+Enter keeps the newline. */
	function onNoteKey(e: KeyboardEvent) {
		if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
		e.preventDefault();
		form?.requestSubmit();
	}
</script>

<svelte:head>
	<title>{t('new.title')}</title>
</svelte:head>

<header>
	<a class="back" href="/">{t('common.back')}</a>
	<h1>{t('common.newImage')}</h1>
</header>

<main>
	<form bind:this={form} onsubmit={save}>
		<div
			class="drop"
			class:filled={!!preview}
			role="button"
			tabindex="0"
			ondragover={(e) => e.preventDefault()}
			ondrop={onDrop}
			onkeydown={(e) => {
				if (e.key === 'Enter' || e.key === ' ') (e.currentTarget as HTMLElement).querySelector('input')?.click();
			}}
		>
			<label class={preview ? 'replace' : 'pick'}>
				<input
					type="file"
					accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
					onchange={(e) => accept(e.currentTarget.files?.[0] ?? null)}
				/>
				{#if preview}
					{t('new.change')}
				{:else}
					<span class="cta">{t('new.pick')}</span>
					<span class="hint">{t('new.dropHint')}</span>
					<span class="hint">{t('new.formats')}</span>
				{/if}
			</label>
			{#if preview}<img src={preview} alt={t('new.preview')} />{/if}
		</div>

		<div class="fields">
			<div class="wide">
				<ProjectPick
					projects={data.projects}
					bind:value={projectId}
					labels={{ project: t('common.project'), inbox: t('common.noProject'), change: t('common.change') }}
				/>
			</div>

			<label class="wide">
				<span>{t('new.note')}</span>
				<textarea bind:value={note} rows="3" placeholder={t('new.notePlaceholder')} onkeydown={onNoteKey}></textarea>
			</label>

			<div class="wide field">
				<label for="tags">{t('common.tags')} <em>{t('new.tagsLimit')}</em>{#if aiBusy} <em>✦ {t('ai.filling')}</em>{/if}</label>
				<TagInput
					id="tags"
					bind:tags
					suggestions={data.tags}
					placeholder={t('new.tagsPlaceholder')}
					removeLabel={(tag) => t('tags.remove', { tag })}
				/>
			</div>

			<label>
				<span>{t('common.level')}</span>
				<select bind:value={level}>
					<option value="">{t('common.noneOption')}</option>
					{#each levelStore.list as l (l.id)}<option value={l.id}>{l.name}</option>{/each}
				</select>
			</label>
		</div>

		{#if error}<p class="err">{error}</p>{/if}

		<div class="submit">
			<button class="primary" type="submit" disabled={busy || !file}>
				{busy ? t('common.saving') : t('common.save')}
			</button>
			<a href="/">{t('common.cancel')}</a>
		</div>
	</form>
</main>

<style>
	header { display: flex; align-items: center; gap: 12px; padding: 16px; border-bottom: 1px solid var(--line); background: var(--surface); }
	h1 { font-size: 1.1rem; margin: 0; }
	.back { text-decoration: none; color: var(--muted); font-size: 0.85rem; }

	main { padding: 16px; max-width: 720px; margin: 0 auto; }
	form { display: grid; gap: 16px; }

	.drop {
		border: 1.5px dashed var(--line);
		border-radius: var(--radius);
		background: var(--surface);
		display: grid;
		place-items: center;
		padding: 28px 16px;
		min-height: 220px;
	}
	.drop.filled { padding: 0; border-style: solid; overflow: hidden; position: relative; }
	.drop img { display: block; width: 100%; max-height: 60vh; object-fit: contain; background: var(--bg); }
	.pick { display: grid; gap: 6px; justify-items: center; cursor: pointer; text-align: center; }
	.pick .cta { font-weight: 600; padding: 0.5rem 1.1rem; border-radius: 8px; background: var(--accent); color: #fff; }
	.pick .hint { color: var(--muted); font-size: 0.8rem; }
	input[type='file'] { display: none; }
	.replace {
		position: absolute;
		right: 10px;
		bottom: 10px;
		z-index: 1;
		cursor: pointer;
		font-size: 0.8rem;
		padding: 0.3rem 0.7rem;
		border-radius: 8px;
		background: rgba(0, 0, 0, 0.65);
		color: #fff;
	}

	.fields { display: grid; gap: 12px; }
	@media (min-width: 560px) { .fields { grid-template-columns: 1fr 1fr; } }
	label, .field { display: grid; gap: 4px; font-size: 0.82rem; color: var(--muted); min-width: 0; }
	label :is(select, textarea) { width: 100%; color: var(--text); }
	.wide { grid-column: 1 / -1; }
	em { font-style: normal; opacity: 0.7; }

	.err { color: #c0392b; margin: 0; font-size: 0.85rem; }
	.submit { display: flex; align-items: center; gap: 16px; }
	.submit a { color: var(--muted); text-decoration: none; font-size: 0.85rem; }
</style>
