<script lang="ts">
	// Shared by the web app and the extension: no app imports here (see ./tags.ts).
	// The save form's destination: the chosen project as text with «Αλλαγή»; the list opens on demand.
	interface Props {
		projects: { id: string; name: string; archived?: boolean }[];
		/** A project id; '' = the Inbox (bindable). */
		value: string;
		labels: { project: string; inbox: string; change: string };
	}
	let { projects, value = $bindable(''), labels }: Props = $props();

	let open = $state(false);
	const live = $derived(projects.filter((p) => !p.archived || p.id === value));
	const name = $derived(live.find((p) => p.id === value)?.name ?? labels.inbox);
</script>

<div class="project-pick">
	<span class="lbl">{labels.project}</span>
	{#if open}
		<!-- svelte-ignore a11y_autofocus -->
		<select bind:value aria-label={labels.project} autofocus onchange={() => (open = false)}>
			<option value="">{labels.inbox}</option>
			{#each live as p (p.id)}<option value={p.id}>{p.name}</option>{/each}
		</select>
	{:else}
		<span class="row">
			<strong>{name}</strong>
			<button type="button" class="change" onclick={() => (open = true)}>{labels.change}</button>
		</span>
	{/if}
</div>

<style>
	.project-pick { display: grid; gap: 4px; min-width: 0; }
	.lbl { font-size: 0.8rem; color: var(--muted, #6b6b6b); }
	.row { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
	strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text, #171717); }
	.change {
		border: 0;
		background: none;
		padding: 0;
		font: inherit;
		font-size: 0.85rem;
		color: var(--accent, #1b5e64);
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	select { width: 100%; }
</style>
