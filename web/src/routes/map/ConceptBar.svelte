<script lang="ts">
	import { t } from '#lib/i18n.js';
	import Icon from './Icon.svelte';

	// The concept map's own bar: how many groups, and what the server is doing. While the model names
	// the groups, a thin bar fills along the bottom edge; the board stays usable meanwhile (the groups
	// are already drawn with stand-in names).

	export type ConceptStatus = 'loading' | 'naming' | 'named' | 'ready' | 'few' | 'error';

	interface Props {
		k: number;
		min: number;
		max: number;
		status: ConceptStatus;
		groups: number;
		unplaced: number;
		/** Groups in a zone that still have no name. */
		unnamed: number;
		/** Naming is possible: the model is only called when the user presses the button. */
		canName: boolean;
		/** Tokens the last naming call used. */
		tokens: number | null;
		/** Share of the naming bar, 0..1. */
		progress: number;
		/** Screen px covered on the right (panel). */
		inset: number;
		/** Another bar sits at the top centre: move down on a narrow screen. */
		low: boolean;
		oncommit: (k: number) => void;
		onname: () => void;
		onclose: () => void;
	}
	let { k, min, max, status, groups, unplaced, unnamed, canName, tokens, progress, inset, low, oncommit, onname, onclose }: Props = $props();

	// The slider shows its value while it moves; the groups change once it is let go.
	let shown = $state(0);
	$effect(() => {
		shown = k;
	});
	const set = (v: number) => {
		const next = Math.max(min, Math.min(max, v));
		shown = next;
		if (next !== k) oncommit(next);
	};
</script>

<div class="cbar" class:low style:--inset="{inset}px" role="region" aria-label={t('concepts.toggle')}>
	<span class="ctitle"><Icon name="groups" size={15} />{t('concepts.toggle')}</span>
	<span class="sep" aria-hidden="true"></span>
	{#if max >= min}
		<div class="kpick">
			<span class="klbl" id="cbar-k">{t('concepts.count')}</span>
			<button type="button" class="kbtn" aria-label={t('concepts.fewer')} disabled={shown <= min} onclick={() => set(shown - 1)}>−</button>
			<input
				type="range"
				{min}
				{max}
				step="1"
				value={shown}
				aria-labelledby="cbar-k"
				oninput={(e) => (shown = +e.currentTarget.value)}
				onchange={(e) => set(+e.currentTarget.value)}
			/>
			<button type="button" class="kbtn" aria-label={t('concepts.more')} disabled={shown >= max} onclick={() => set(shown + 1)}>+</button>
			<output class="kval" aria-live="polite">{shown}</output>
		</div>
		<span class="sep" aria-hidden="true"></span>
	{/if}
	<span class="status" class:busy={status === 'naming' || status === 'loading'} class:done={status === 'named'} aria-live="polite">
		{#if status === 'naming'}
			<span class="dot" aria-hidden="true"></span>{t('concepts.naming')}
		{:else if status === 'loading'}
			<span class="dot" aria-hidden="true"></span>{t('concepts.loading')}
		{:else if status === 'named'}
			<Icon name="check" size={14} />{tokens ? t('concepts.namedCost', { n: tokens.toLocaleString() }) : t('concepts.named')}
		{:else if status === 'few'}
			{t('concepts.few')}
		{:else if status === 'error'}
			{t('concepts.failed')}
		{:else}
			{t('concepts.ready', { n: groups })}{#if unplaced}<span class="soft">&nbsp;· {t('concepts.unplaced', { n: unplaced })}</span>{/if}
		{/if}
	</span>
	{#if canName && status !== 'naming' && status !== 'loading'}
		<button type="button" class="cname" onclick={onname}>{t('concepts.name', { n: unnamed })}</button>
	{/if}
	<button type="button" class="cx" aria-label={t('concepts.close')} title={t('concepts.close')} onclick={onclose}><Icon name="x" size={14} /></button>
	{#if status === 'naming'}
		<div
			class="prog"
			role="progressbar"
			aria-label={t('concepts.naming')}
			aria-valuemin="0"
			aria-valuemax="100"
			aria-valuenow={Math.round(progress * 100)}
		>
			<span style:transform="scaleX({progress})"></span>
		</div>
	{/if}
</div>

<style>
	.cbar {
		position: absolute;
		top: 12px;
		left: 12px;
		z-index: 6;
		display: flex;
		align-items: center;
		gap: 4px;
		max-width: calc(100% - var(--inset, 0px) - 24px);
		height: 40px;
		padding: 0 4px 0 12px;
		border-radius: var(--r-pill);
		background: var(--raised);
		box-shadow:
			0 12px 32px -12px rgb(0 0 0 / 0.3),
			0 0 0 1px var(--line);
		font-size: 13px;
		color: var(--text);
		white-space: nowrap;
		overflow: hidden;
		animation: cbar-in 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes cbar-in {
		from {
			opacity: 0;
			transform: translateY(-4px);
		}
	}
	.ctitle {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-weight: 600;
		color: var(--accent);
	}
	.sep {
		width: 1px;
		height: 18px;
		margin: 0 6px;
		background: var(--line);
		flex: none;
	}
	.kpick {
		display: flex;
		align-items: center;
		gap: 2px;
	}
	.klbl {
		color: var(--muted);
		margin-right: 4px;
	}
	.kbtn {
		width: 28px;
		height: 28px;
		border: 0;
		border-radius: var(--r-pill);
		background: transparent;
		color: var(--text);
		font: 600 15px/1 var(--font-sans);
		cursor: pointer;
	}
	.kbtn:hover:not(:disabled) {
		background: var(--sunk);
	}
	.kbtn:disabled {
		opacity: 0.35;
		cursor: default;
	}
	input[type='range'] {
		width: 110px;
		accent-color: var(--accent);
	}
	.kval {
		min-width: 2ch;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
		text-align: center;
	}
	.status {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		padding: 0 6px;
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--muted);
	}
	.status.busy {
		color: var(--text);
	}
	.status.done {
		color: var(--ok);
		font-weight: 600;
		animation: done-in 0.5s cubic-bezier(0.3, 1.6, 0.5, 1);
	}
	@keyframes done-in {
		from {
			transform: scale(0.9);
			opacity: 0;
		}
	}
	.soft {
		color: var(--faint);
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--accent);
		animation: pulse 1.1s ease-in-out infinite;
	}
	@keyframes pulse {
		50% {
			opacity: 0.25;
			transform: scale(0.7);
		}
	}
	.cname {
		height: 28px;
		padding: 0 12px;
		border: 0;
		border-radius: var(--r-pill);
		background: var(--accent);
		color: var(--on-accent);
		font: 600 13px/1 var(--font-sans);
		cursor: pointer;
	}
	.cname:hover {
		filter: brightness(1.08);
	}
	.cx {
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		flex: none;
		border: 0;
		border-radius: var(--r-pill);
		background: transparent;
		color: var(--muted);
		cursor: pointer;
	}
	.cx:hover {
		background: var(--sunk);
		color: var(--text);
	}
	.prog {
		position: absolute;
		left: 14px;
		right: 14px;
		bottom: 3px;
		height: 3px;
		border-radius: 2px;
		background: var(--sunk);
		overflow: hidden;
	}
	.prog span {
		display: block;
		height: 100%;
		background: var(--accent);
		transform-origin: left;
		transition: transform 0.4s linear;
	}
	@media (max-width: 640px) {
		.cbar {
			right: 12px;
			max-width: none;
		}
		.cbar.low {
			top: 60px;
		}
		.ctitle {
			display: none;
		}
		.ctitle + .sep {
			display: none;
		}
		input[type='range'] {
			width: 72px;
		}
		.klbl {
			display: none;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.cbar,
		.status.done,
		.dot {
			animation: none;
		}
	}
</style>
