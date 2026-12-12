<script lang="ts">
	import { t } from '#lib/i18n.js';
	import type PocketBase from 'pocketbase';
	import { imageUrls, listInspirationsByIds, thumbUrl } from '#lib/inspirations.js';
	import { similarTo } from '#lib/semantic.js';
	import type { Inspiration } from '#lib/types.js';
	import { smart } from '#lib/smart.svelte.js';
	import CropImg from '#lib/components/CropImg.svelte';

	// Images that look like image `id`, from its own project or from all projects. The server compares
	// the stored vectors, so this makes no model call.
	interface Props {
		pb: PocketBase;
		id: string;
		/** Open a result in place (the map selects it). */
		onpick: (id: string) => void;
		/** Already-loaded inspirations by id (e.g. on the map) so results render without an extra fetch. */
		known?: ReadonlyMap<string, Inspiration>;
		/** Resolves an image URL from a known inspiration without calling imageUrls(). */
		urlOf?: (i: Inspiration) => string | null;
	}
	let { pb, id, onpick, known, urlOf }: Props = $props();
	const enabled = $derived(smart.embed);

	/** At most this many: a few close images, not a gallery. */
	const LIMIT = 3;

	let scope = $state<'project' | 'all'>('project');
	let phase = $state<'loading' | 'ready' | 'hidden'>('loading');
	let items = $state<Inspiration[]>([]);
	let urls = $state<Record<string, string>>({});
	/** This project has none, but other projects do: the row stays, so the user can switch. */
	let elsewhere = $state(false);
	let latest = 0;

	$effect(() => {
		const s = scope;
		const imageId = id;
		if (!enabled) {
			phase = 'hidden';
			return;
		}
		const mine = ++latest;
		phase = 'loading';
		(async () => {
			try {
				const r = await similarTo(pb, imageId, s, LIMIT);
				if (mine !== latest) return;
				// No vector yet: no section. Nothing alike: the section says so, and other projects may have some.
				let other = false;
				if (r.ready && !r.results.length && s === 'project') {
					if (r.has_other !== undefined) {
						other = r.has_other;
					} else {
						const all = await similarTo(pb, imageId, 'all', 1);
						if (mine !== latest) return;
						other = all.results.length > 0;
					}
				}
				const hitIds = r.results.map((h) => h.id);
				let rows: Inspiration[] = [];
				let u: Record<string, string> = {};
				if (hitIds.length) {
					const missing = known ? hitIds.filter((hid) => !known.has(hid)) : hitIds;
					const fetched = missing.length ? await listInspirationsByIds(pb, missing) : [];
					if (mine !== latest) return;
					const fetchedMap = new Map(fetched.map((row) => [row.id, row]));
					rows = hitIds.flatMap((hid) => {
						const row = known?.get(hid) ?? fetchedMap.get(hid);
						return row ? [row] : [];
					});
					const needUrls: Inspiration[] = [];
					for (const row of rows) {
						const local = urlOf?.(row);
						if (local && row.image_path) u[row.image_path] = local;
						else needUrls.push(row);
					}
					if (needUrls.length) {
						u = { ...u, ...(await imageUrls(pb, needUrls)) };
					}
				}
				if (mine !== latest) return;
				[items, urls, elsewhere] = [rows, u, other];
				phase = r.ready || rows.length || other ? 'ready' : 'hidden';
			} catch {
				if (mine === latest) phase = 'hidden';
			}
		})();
	});
</script>

{#if enabled && (phase === 'ready' || (phase === 'loading' && (items.length || elsewhere)))}
	<section class="similar" class:busy={phase === 'loading'} aria-label={t('similar.title')} aria-busy={phase === 'loading'}>
		<div class="head">
			<span class="lbl">{t('similar.title')}</span>
			<div class="seg" role="group" aria-label={t('similar.title')}>
				<button type="button" class={['chip', scope === 'project' && 'on']} aria-pressed={scope === 'project'} onclick={() => (scope = 'project')}>{t('similar.scopeProject')}</button>
				<button type="button" class={['chip', scope === 'all' && 'on']} aria-pressed={scope === 'all'} onclick={() => (scope = 'all')}>{t('similar.scopeAll')}</button>
			</div>
		</div>

		{#if items.length === 0}
			<p class="msg">{elsewhere ? t('similar.onlyElsewhere') : t('similar.none')}</p>
		{:else}
			<!-- Old results while the new ones load: no clicks, no keys. -->
			<ul class="strip" inert={phase === 'loading'}>
				{#each items as it (it.id)}
					{@const label = it.note ? it.note.slice(0, 60) : t('item.alt')}
					<li>
						<button type="button" class="tile" aria-label={label} onclick={() => onpick(it.id)}>{@render thumb(it)}</button>
					</li>
				{/each}
			</ul>
		{/if}
	</section>
{/if}

{#snippet thumb(it: Inspiration)}
	{#if urls[it.image_path]}
		<CropImg src={thumbUrl(urls[it.image_path]) ?? ''} crop={it.crop} fit="cover" />
	{:else}
		<span class="missing">{t('common.noImage')}</span>
	{/if}
{/snippet}

<style>
	.similar {
		display: grid;
		gap: 8px;
		animation: sim-in 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
		transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.similar.busy {
		opacity: 0.55;
	}
	@keyframes sim-in {
		from {
			opacity: 0;
			transform: translateY(4px);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.similar {
			animation: none;
		}
	}
	.head {
		display: flex;
		align-items: center;
		gap: 10px;
		flex-wrap: wrap;
		justify-content: space-between;
	}
	.lbl {
		font-size: 12.5px;
		font-weight: 600;
		color: var(--muted);
	}
	.seg {
		display: flex;
		gap: 6px;
		flex-wrap: wrap;
	}
	.msg {
		margin: 0;
		font-size: 13px;
		color: var(--muted);
	}
	/* One row under the image, scrolled sideways: the picture above stays the main thing. */
	.strip {
		list-style: none;
		margin: 0;
		padding: 0 0 4px;
		display: flex;
		gap: 6px;
		overflow-x: auto;
		scroll-snap-type: x proximity;
		scrollbar-width: thin;
		scrollbar-color: var(--line-strong) transparent;
	}
	.strip li {
		flex: none;
		width: var(--sim-tile, 72px);
		scroll-snap-align: start;
	}
	.tile {
		position: relative;
		display: block;
		width: 100%;
		padding: 0;
		border: 0;
		aspect-ratio: 1;
		overflow: hidden;
		border-radius: var(--r-ctl);
		background: var(--sunk);
		cursor: pointer;
		transition: transform 150ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.tile:hover {
		transform: translateY(-1px);
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.06), 0 8px 24px -12px rgb(0 0 0 / 0.25);
	}
	.tile:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	@media (prefers-reduced-motion: reduce) {
		.tile {
			transition: none;
		}
	}
	.missing {
		display: grid;
		place-items: center;
		height: 100%;
		font-size: 11px;
		color: var(--faint);
	}
</style>
