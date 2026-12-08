<script lang="ts">
	// One top bar for the library pages (projects, images, sources): where you are, where you can go,
	// one primary action, and the account settings in one menu instead of a row of switches.
	import type PocketBase from 'pocketbase';
	import { goto } from '$app/navigation';
	import { t } from '#lib/i18n.js';
	import AiSwitch from './AiSwitch.svelte';
	import EmbedSwitch from './EmbedSwitch.svelte';
	import LanguageSwitch from './LanguageSwitch.svelte';
	import LevelManager from './LevelManager.svelte';

	interface Props {
		pb: PocketBase;
		current: 'projects' | 'images' | 'sources';
		/** The map of what is in view (a project's map from inside that project). */
		mapHref?: string;
		/** Called after the level manager closes (a page may drop a filter on a removed level). */
		onlevelsclosed?: () => void;
	}
	let { pb, current, mapHref = '/map', onlevelsclosed }: Props = $props();

	let open = $state(false);
	let managingLevels = $state(false);
	let leaving = $state(false);
	let menuEl = $state<HTMLDivElement | null>(null);
	const email = $derived((pb.authStore.record?.email as string | undefined) ?? '');
	const userId = $derived(pb.authStore.record?.id ?? '');

	async function logout() {
		leaving = true;
		pb.authStore.clear();
		await goto('/login');
	}

	function onWindowDown(e: PointerEvent) {
		if (open && menuEl && !menuEl.contains(e.target as Node)) open = false;
	}
	function onWindowKey(e: KeyboardEvent) {
		if (open && e.key === 'Escape') {
			open = false;
			e.preventDefault();
		}
	}
</script>

<svelte:window onpointerdown={onWindowDown} onkeydown={onWindowKey} />

<header class="appnav">
	<a class="brand" href="/">Moodboard</a>
	<nav class="tabs" aria-label={t('nav.aria')}>
		<a href="/" aria-current={current === 'projects' ? 'page' : undefined}>{t('nav.projects')}</a>
		<a href="/?v=images" aria-current={current === 'images' ? 'page' : undefined}>{t('nav.images')}</a>
		<a href="/sources" aria-current={current === 'sources' ? 'page' : undefined}>{t('common.sources')}</a>
		<a href={mapHref}>{t('common.map')}</a>
	</nav>
	<div class="end">
		<a class="btn primary add" href="/new">{t('common.newImagePlus')}</a>
		<div class="menu" bind:this={menuEl}>
			<button
				type="button"
				class="btn ghost gear"
				aria-haspopup="true"
				aria-expanded={open}
				aria-label={t('nav.settings')}
				title={t('nav.settings')}
				onclick={() => (open = !open)}
			>
				<svg viewBox="0 0 16 16" aria-hidden="true">
					<path d="M2 4.5h7M12.5 4.5H14M2 11.5h2M7.5 11.5H14" />
					<circle cx="10.75" cy="4.5" r="1.75" />
					<circle cx="5.75" cy="11.5" r="1.75" />
				</svg>
			</button>
			{#if open}
				<div class="pop" role="group" aria-label={t('nav.settings')}>
					{#if email}<p class="who">{email}</p>{/if}
					<button type="button" class="btn ghost row" onclick={() => ((managingLevels = true), (open = false))}>{t('common.levels')}…</button>
					<div class="row switch"><AiSwitch /></div>
					<div class="row switch"><EmbedSwitch {pb} /></div>
					<div class="row switch"><LanguageSwitch /></div>
					<hr />
					<button type="button" class="btn ghost row" disabled={leaving} onclick={logout}>{leaving ? '…' : t('common.logout')}</button>
				</div>
			{/if}
		</div>
	</div>
</header>

{#if managingLevels && userId}
	<LevelManager
		{pb}
		{userId}
		onclose={() => {
			managingLevels = false;
			onlevelsclosed?.();
		}}
	/>
{/if}

<style>
	.appnav {
		position: sticky;
		top: 0;
		z-index: 8;
		display: flex;
		align-items: center;
		gap: 20px;
		min-height: 56px;
		padding: 0 20px;
		border-bottom: 1px solid var(--line);
		background: var(--surface);
	}
	.brand {
		font-family: var(--font-serif);
		font-size: 1.15rem;
		font-weight: 600;
		letter-spacing: -0.01em;
		color: var(--text);
		text-decoration: none;
		white-space: nowrap;
	}
	.tabs {
		display: flex;
		align-self: stretch;
		gap: 4px;
		min-width: 0;
		overflow-x: auto;
		scrollbar-width: none;
	}
	.tabs a {
		display: flex;
		align-items: center;
		padding: 0 10px;
		border-bottom: 2px solid transparent;
		color: var(--muted);
		font-size: 14px;
		text-decoration: none;
		white-space: nowrap;
		transition:
			color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
			border-color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.tabs a:hover {
		color: var(--text);
	}
	.tabs a[aria-current='page'] {
		color: var(--text);
		font-weight: 600;
		border-bottom-color: var(--accent);
	}
	.end {
		display: flex;
		align-items: center;
		gap: 8px;
		margin-left: auto;
	}
	.add {
		font-size: 0.85rem;
	}
	.menu {
		position: relative;
	}
	.gear {
		display: grid;
		place-items: center;
		width: 36px;
		height: 36px;
		padding: 0;
	}
	.gear svg {
		width: 18px;
		height: 18px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.4;
		stroke-linecap: round;
	}
	.pop {
		position: absolute;
		top: calc(100% + 6px);
		right: 0;
		z-index: 20;
		display: grid;
		gap: 4px;
		min-width: 240px;
		padding: 8px;
		border-radius: var(--r-panel);
		background: var(--raised);
		box-shadow:
			0 12px 32px -12px rgb(0 0 0 / 0.3),
			0 0 0 1px var(--line);
		animation: pop-in 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes pop-in {
		from {
			opacity: 0;
			transform: translateY(-4px);
		}
	}
	.who {
		margin: 2px 8px 6px;
		color: var(--muted);
		font-size: 12.5px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.row {
		justify-content: flex-start;
		width: 100%;
		text-align: left;
	}
	.switch :global(.btn),
	.switch :global(select) {
		width: 100%;
		justify-content: flex-start;
	}
	hr {
		margin: 4px 0;
		border: 0;
		border-top: 1px solid var(--line);
	}
	@media (max-width: 640px) {
		.appnav {
			gap: 10px;
			padding: 0 12px;
		}
		/* The Projects tab is the way home on a phone. */
		.brand {
			display: none;
		}
		.tabs a {
			padding: 0 7px;
		}
	}
	/* Same width as the home page's round + button, which takes over the action there. */
	@media (max-width: 560px) {
		.add {
			display: none;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.pop {
			animation: none;
		}
	}
</style>
