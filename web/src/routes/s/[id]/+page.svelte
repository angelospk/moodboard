<script lang="ts">
	import { onMount } from 'svelte';
	import { t } from '#lib/i18n.js';
	// Read-only view of a public board: the owner's layout, images and what the owner chose to show.
	// Nothing here writes: the board gets no client, no save flag and no editing callbacks, and the server has no write route.
	import Board from '../../map/Board.svelte';
	import TagChips from '../../map/TagChips.svelte';
	import Icon from '../../map/Icon.svelte';
	import ImageViewer from '#lib/components/ImageViewer.svelte';
	import { tagStats, viewerList, zoneColors } from '../../map/board.js';
	import { publicImageUrl } from '#lib/share.js';
	import { CardWarmer } from '#lib/prefetch.js';
	import { BoardViewer } from '#lib/viewer.svelte.js';
	import { hostOf } from '#lib/sources.js';
	import type { Inspiration } from '#lib/types.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const items = $derived(data.board?.inspirations ?? []);
	let notesOn = $state(true);
	let highlight = $state<string | null>(null);
	let selectedId = $state<string | null>(null);
	let board = $state<ReturnType<typeof Board>>();

	const tagCounts = $derived(tagStats(items));
	const colors = $derived(zoneColors(tagCounts.map((t) => t.tag)));
	const urlOf = (i: Inspiration) => publicImageUrl(data.id, i.id, i.ver);
	const hasNotes = $derived(items.some((i) => i.note || i.regions.length));
	const selected = $derived(items.find((i) => i.id === selectedId) ?? null);
	/** Only http(s) sources become links (a javascript: URL would run here). */
	const sourceHost = $derived(hostOf(selected?.source_url));

	// Pre-warm a card's viewer copy the moment the visitor starts pressing it (150-250ms head start before pointerup).
	const warmer = new CardWarmer();
	function warmCard(id: string) {
		const item = items.find((i) => i.id === id);
		if (item) warmer.warm(urlOf(item));
	}
	onMount(() => () => {
		const w = globalThis as { __mbThumbs?: unknown };
		if (w.__mbThumbs) delete w.__mbThumbs;
		warmer.stop();
	});

	// A click on a card opens it full screen (a visitor cannot edit, so there is no panel).
	// The arrows step only through the opened card's zone tag, until the visitor picks another chip.
	const viewer = new BoardViewer(
		(tag) => viewerList(items, tag),
		(id) => items.find((i) => i.id === id)?.tags?.[0]
	);
	const viewTags = $derived(tagCounts.map((s) => ({ ...s, color: colors.get(s.tag)?.dark })));
</script>

<svelte:head>
	<title>{data.board?.project.name ?? t('public.title')} · Moodboard</title>
	<meta name="referrer" content="no-referrer" />
	<meta name="robots" content="noindex" />
</svelte:head>

<div class="page">
	<header class="bar">
		<div class="title">
			<span class="brand">Moodboard</span>
			{#if data.board}<h1>{data.board.project.name}</h1>{/if}
		</div>
		<span class="ro">{t('public.readOnly')}</span>
		{#if data.board}
			<div class="actions">
				{#if hasNotes}<button type="button" class="btn ghost" aria-pressed={notesOn} onclick={() => (notesOn = !notesOn)} title={t('common.notes')}>
					<Icon name="notes" size={15} /> {t('common.notes')}
				</button>{/if}
				<button type="button" class="btn ghost" onclick={() => board?.fit()} title={t('common.fit')}>
					<Icon name="fit" size={15} />
				</button>
			</div>
		{/if}
	</header>

	{#if data.board?.project.description}
		<p class="desc">{data.board.project.description}</p>
	{/if}
	{#if tagCounts.length}
		<div class="tagrow">
			<TagChips tags={tagCounts} {colors} {highlight} ontoggle={(t) => (highlight = highlight === t ? null : t)} />
		</div>
	{/if}

	<div class="body">
		{#if data.error}
			<p class="msg">{data.error}</p>
		{:else if !items.length}
			<p class="msg">{t('public.empty')}</p>
		{:else}
			<Board
				bind:this={board}
				{items}
				{urlOf}
				{colors}
				size={260}
				{notesOn}
				{selectedId}
				{highlight}
				matches={null}
				scope="shared"
				seed={data.board?.positions ?? {}}
				rightInset={0}
				onselect={(id) => ((selectedId = id), viewer.open(id))}
				oncardintent={warmCard}
				onbackground={() => (selectedId = null)}
			/>
		{/if}
		{#if viewer.item}
			{@const item = viewer.item}
			<ImageViewer
				{...viewer.nav(urlOf)}
				src={urlOf(item)}
				alt={item.note || t('item.alt')}
				sourceUrl={item.source_url}
				crop={item.crop}
				regions={item.regions}
				note={item.note}
				tags={viewTags}
			/>
		{/if}
		{#if selected?.source_url && sourceHost}
			<a class="source" href={selected.source_url} target="_blank" rel="noopener noreferrer">
				<Icon name="open" size={14} /> {selected.source_title || sourceHost}
			</a>
		{/if}
	</div>
</div>

<style>
	.page {
		position: fixed;
		inset: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg);
		overflow: hidden;
	}
	.bar {
		flex: none;
		height: 56px;
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 0 16px 0 20px;
		background: var(--surface);
		border-bottom: 1px solid var(--line);
		position: relative;
		z-index: 20;
	}
	.title {
		display: flex;
		align-items: baseline;
		gap: 10px;
		min-width: 0;
	}
	.brand {
		color: var(--muted);
		font-size: 14px;
	}
	h1 {
		margin: 0;
		font-family: var(--font-serif);
		font-size: 18px;
		font-weight: 500;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.ro {
		font-size: 12.5px;
		font-weight: 600;
		color: var(--muted);
		border: 1px solid var(--line);
		border-radius: var(--r-pill);
		padding: 2px 10px;
		white-space: nowrap;
	}
	.actions {
		margin-left: auto;
		display: flex;
		gap: 4px;
	}
	.actions [aria-pressed='true'] {
		color: var(--accent);
	}
	.desc {
		flex: none;
		margin: 0;
		padding: 8px 20px;
		color: var(--muted);
		font-size: 14px;
		background: var(--surface);
		border-bottom: 1px solid var(--line);
		white-space: pre-line;
	}
	.tagrow {
		flex: none;
		height: 40px;
		display: flex;
		align-items: center;
		padding: 0 20px;
		background: var(--surface);
		border-bottom: 1px solid var(--line);
		position: relative;
		z-index: 10;
	}
	.body {
		position: relative;
		flex: 1;
		min-height: 0;
	}
	.msg {
		color: var(--muted);
		padding: 32px 20px;
		margin: 0;
	}
	.source {
		position: absolute;
		left: 50%;
		bottom: 24px;
		transform: translateX(-50%);
		z-index: 20;
		display: inline-flex;
		gap: 6px;
		align-items: center;
		max-width: calc(100% - 32px);
		padding: 8px 14px;
		border-radius: var(--r-pill);
		background: var(--raised);
		color: var(--text);
		font-size: 14px;
		text-decoration: none;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.3), 0 0 0 1px var(--line);
	}
	@media (max-width: 640px) {
		.brand {
			display: none;
		}
		.actions .btn:first-child {
			font-size: 0;
			gap: 0;
		}
	}
</style>
