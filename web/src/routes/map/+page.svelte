<script lang="ts">
	import { sourceProjectNames } from '#lib/sourceProjects.js';
	import { reloadData } from '#lib/reload.js';
	import { forceNextLoad } from '#lib/datacache.js';
	import { isGifUrl } from '#lib/crop.js';
	import { t } from '#lib/i18n.js';
	// Project board: header, tag row, canvas with tag zones, dock, inspiration panel.
	// Board.svelte owns the canvas (simulation, pan/zoom, drag, drop, saved positions); this page owns
	// the data, filters, selection, adding images, menus and toasts.
	import { goto, replaceState } from '$app/navigation';
	import { searchByMeaning, similarTo, SmartSearchError } from '#lib/semantic.js';
	import { needSmart, smart } from '#lib/smart.svelte.js';
	import { page } from '$app/state';
	import { onMount, tick, untrack } from 'svelte';
	import type { Crop, Inspiration, Level } from '#lib/types.js';
	import {
		checkImage,
		newId,
		copyInspiration,
		createInspiration,
		getInspiration,
		listSourceProjectNames,
		projectCounts,
		deleteInspiration,
		updateInspiration,
		imageUrls,
		toInspiration,
		thumbUrl
	} from '#lib/inspirations.js';
	import { applyEvent, subscribeLive } from '#lib/realtime.js';
	import type { RecordModel, RecordSubscription } from 'pocketbase';
	import InspirationPanel from '#lib/components/InspirationPanel.svelte';
	import ImageViewer from '#lib/components/ImageViewer.svelte';
	import { BoardViewer } from '#lib/viewer.svelte.js';
	import Board, { type BoardContext, type Spot } from './Board.svelte';
	import BoardHeader from './BoardHeader.svelte';
	import TagChips from './TagChips.svelte';
	import Dock from './Dock.svelte';
	import ConceptBar, { type ConceptStatus } from './ConceptBar.svelte';
	import {
		canName,
		clampK,
		conceptView,
		conceptChips,
		conceptKeyOf,
		getConcepts,
		K_MAX,
		K_MIN,
		loadConceptPrefs,
		nameConcepts,
		stableOrder,
		waitsForVectors,
		namingProgress,
		renamed,
		REVIEW,
		saveConceptPrefs,
		groupWriter,
		type ConceptsAnswer
	} from '#lib/concepts.js';
	import ContextMenu, { type MenuItem } from './ContextMenu.svelte';
	import Toasts, { type Toast } from './Toasts.svelte';
	import Icon from './Icon.svelte';
	import ShareMenu from './ShareMenu.svelte';
	import { CARD_GAP, isTyping, resultIds, scopeCounts, searchText, tagStats, viewerList, zoneColors } from './board.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const LS_KEY = 'moodboard:map';
	const SIZE_MIN = 140;
	const SIZE_MAX = 520;
	const PANEL_W = 400;
	const MOBILE = 640;
	const ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/avif';

	const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

	// ------------------------------------------------------------------ Data

	/** Cards added here whose upload has not finished, by id. Not reactive: read only when the server
	 *  data reloads, so a reload during an upload keeps those cards on the board. */
	const pendingRows = new Map<string, Inspiration>();
	$effect(() => {
		for (const i of data.inspirations) pendingRows.delete(i.id);
	});
	/** Local copy of the rows: edits, adds and deletes show at once; a reload replaces it. */
	let items = $derived.by(() => {
		const known = new Set(data.inspirations.map((i) => i.id));
		return [...[...pendingRows.values()].filter((r) => !known.has(r.id)), ...data.inspirations];
	});
	const itemsById = $derived(new Map(items.map((i) => [i.id, i])));
	/** Source projects for the panel's autocomplete: this map's rows, plus every project's names, asked
	 *  once when a panel first opens (the map holds one project's rows). */
	let otherSources = $state.raw<string[]>([]);
	const sourceProjects = $derived([...new Set([...sourceProjectNames(items), ...otherSources])]);
	let sourcesAsked = false;
	$effect(() => {
		if (!panelOpen || sourcesAsked) return;
		sourcesAsked = true;
		listSourceProjectNames(data.pb).then((n) => (otherSources = n), () => {});
	});
	/** Blob URLs of images added in this session, by inspiration id. */
	let localUrls = $state.raw<Record<string, string>>({});
	/** Image URLs of rows that arrived live (added on another device), by image path. */
	let liveUrls = $state.raw<Record<string, string>>({});

	/** Full-size URL. The file token is cached for days, so a reload gives the same URL (browser cache). */
	function urlOf(i: Inspiration): string | null {
		return localUrls[i.id] ?? data.urls[i.image_path] ?? liveUrls[i.image_path] ?? null;
	}

	function setItem(row: Inspiration) {
		items = items.map((i) => (i.id === row.id ? { ...i, ...row } : i));
	}

	// -------------------------------------------------------------- Filters

	// Shallow navigations update `page.shallow.url`, not `page.url` (SvelteKit 3).
	const projectParam = $derived((page.shallow?.url ?? page.url).searchParams.get('project'));
	const project = $derived.by(() => {
		const p = projectParam;
		if (!p || p === 'all') return 'all';
		if (p === 'none') return 'none';
		return data.projects.some((x) => x.id === p) ? p : 'all';
	});
	const projectName = $derived(
		project === 'all'
			? t('common.allProjects')
			: project === 'none'
				? t('common.noProject')
				: (data.projects.find((p) => p.id === project)?.name ?? 'Project')
	);
	/** Project of new images added on this board. */
	const newProjectId = $derived(project === 'all' || project === 'none' ? null : project);

	let level = $state<Level | ''>('');
	let search = $state('');
	let highlight = $state<string | null>(null);
	let notesOn = $state(false);
	let size = $state(220);
	let prefsLoaded = false;

	const inProject = $derived(
		items.filter((i) => (project === 'none' ? i.project_id === null : project === 'all' || i.project_id === project))
	);
	const filtered = $derived(level ? inProject.filter((i) => i.level === level) : inProject);

	// Search by meaning: the ids the server found for the last query, best first (needs consent).
	let byMeaning = $state(false);
	let meaningBusy = $state(false);
	let meaning = $state<{ q: string; scope: string; ids: string[] } | null>(null);

	const matches = $derived.by(() => {
		const q = search.trim().toLowerCase();
		if (byMeaning) {
			// Until Enter runs the query (or after the text changed), nothing is dimmed.
			if (!meaning || meaning.q !== search.trim() || meaning.scope !== project) return null;
			const shown = new Set(filtered.map((i) => i.id));
			return new Set(meaning.ids.filter((id) => shown.has(id)));
		}
		if (!q) return null;
		return new Set(filtered.filter((i) => searchText(i).includes(q)).map((i) => i.id));
	});

	async function toggleMeaning() {
		if (!byMeaning && !(await needSmart('embed'))) return;
		byMeaning = !byMeaning;
		meaning = null;
	}

	async function runMeaning() {
		const q = search.trim();
		if (!q || meaningBusy) return;
		if (!(await needSmart('embed'))) return;
		meaningBusy = true;
		try {
			const asked = project;
			const out = await searchByMeaning(data.pb, q, asked !== 'all' && asked !== 'none' ? asked : '');
			// The user moved to another project meanwhile: these results are for the old one.
			if (asked !== project) return;
			if (!out.enabled) {
				toast(t('search.meaningUnavailable'));
				return;
			}
			meaning = { q, scope: asked, ids: out.results.map((h) => h.id) };
			if (!meaning.ids.length) toast(t('search.meaningNone'));
		} catch (e) {
			toast({ text: e instanceof SmartSearchError && e.kind === 'limit' ? t('search.meaningLimit') : t('search.meaningFailed'), tone: 'error' }, 5000);
		} finally {
			meaningBusy = false;
		}
	}

	const tagCounts = $derived(tagStats(filtered));
	const colors = $derived(zoneColors(tagCounts.map((t) => t.tag)));

	/** The server's image counts per project; asked again whenever the project menu opens, since rows
	 *  of other projects change without reaching this map. */
	let serverCounts = $derived(data.counts);
	$effect(() => {
		if (switcherOpen && data.positionsScope !== 'all') projectCounts(data.pb).then((c) => (serverCounts = c), () => {});
	});
	const options = $derived.by(() => {
		const per = scopeCounts(data.positionsScope, serverCounts, items);
		return [
			{ id: 'all', name: t('common.allProjects'), count: Object.values(per).reduce((a, b) => a + b, 0) },
			...data.projects
				.filter((p) => !p.archived || p.id === project)
				.map((p) => ({ id: p.id, name: p.name, count: per[p.id] ?? 0 })),
			{ id: 'none', name: t('common.noProject'), count: per[''] ?? 0 }
		];
	});

	// A highlighted tag that left the view is no longer a filter.
	$effect(() => {
		const h = highlight;
		if (h && !chips.some((t) => t.tag === h)) untrack(() => (highlight = null));
	});

	function selectProject(id: string) {
		const url = id === 'all' ? '/map' : `/map?project=${encodeURIComponent(id)}`;
		highlight = null;
		// `reset: false` keeps focus and scroll.
		void goto(url, { replace: true, reset: false });
	}

	function toggleTag(tag: string) {
		highlight = highlight === tag ? null : tag;
	}

	// ------------------------------------------------------- Concept groups

	// The zones can show groups of images that look alike instead of tags. The groups come at once
	// (stored vectors, no model call); their names follow from one model call, only for groups with no
	// name yet. Meanwhile the board shows the groups with the most common tag as a stand-in name.
	const canConcepts = $derived(smart.embed && project !== 'none' && !!data.userId);
	let conceptsOn = $state(false);
	let conceptK = $state(6);
	let concepts = $state.raw<ConceptsAnswer | null>(null);
	let conceptStatus = $state<ConceptStatus>('loading');
	let namingSince = $state<number | null>(null);
	let namingShare = $state(0);
	let freshZones = $state.raw<Set<string>>(new Set());
	let prevLabels: Map<string, string> | null = null;
	let conceptRun = 0;
	let freshTimer: ReturnType<typeof setTimeout> | undefined;
	let conceptTokens = $state<number | null>(null);
	// Images still without a vector (just uploaded): ask again a few times while they are embedded.
	let unplacedTimer: ReturnType<typeof setTimeout> | undefined;
	let unplacedTries = 0;

	/** Groups need about two images each; the slider stops there. */
	const conceptMax = $derived(clampK(K_MAX, inProject.length));
	const cview = $derived(conceptsOn && canConcepts && concepts?.enabled ? conceptView(concepts, items, t('concepts.review')) : null);
	/** Concept zones: grouped images in group order, best fit first; the rest float after them. */
	const boardItems = $derived(
		cview ? [...filtered].sort((a, b) => (cview.rank.get(a.id) ?? 1e9) - (cview.rank.get(b.id) ?? 1e9)) : filtered
	);
	const conceptZoneOf = $derived(cview ? (i: Inspiration) => cview.zoneOf.get(i.id) ?? null : undefined);
	const boardColors = $derived(cview ? zoneColors([...cview.label.keys()]) : colors);
	/** Zones keep their place when a group grows or shrinks (a move, a new image). */
	let zoneOrder = $state.raw<string[]>([]);
	let zoneMembers = new Map<string, string[]>();
	// «Για έλεγχο» is no group of the server: it always comes last.
	const zoneRank = $derived(cview ? new Map([...zoneOrder, REVIEW].map((k, i) => [k, i])) : null);
	/** The chip row: tags, or the concept groups in concept mode. A chip highlights its zone. */
	const chips = $derived(
		cview && concepts ? conceptChips(concepts, cview, new Set(filtered.map((i) => i.id))) : tagCounts
	);
	const chipColors = $derived(cview ? boardColors : colors);

	// Each map remembers its own choice.
	$effect(() => {
		const p = project;
		untrack(() => {
			const pref = loadConceptPrefs(p);
			conceptsOn = pref.on;
			conceptK = pref.k;
			concepts = null;
			prevLabels = null;
			zoneOrder = [];
			zoneMembers = new Map();
		});
	});

	function setConcepts(on: boolean, k = conceptK) {
		if (on !== conceptsOn) highlight = null; // a tag is not a group, nor the other way round
		conceptsOn = on;
		conceptK = k;
		saveConceptPrefs(project, { on, k });
	}

	async function toggleConcepts() {
		if (!conceptsOn && !(await needSmart('embed'))) return;
		setConcepts(!conceptsOn);
	}

	function applyConcepts(a: ConceptsAnswer) {
		concepts = a;
		const next = a.groups.map((g) => ({ key: g.key, ids: g.members.map((m) => m.id) }));
		zoneOrder = stableOrder(zoneOrder, zoneMembers, next);
		zoneMembers = new Map(next.map((g) => [g.key, g.ids]));
		const v = conceptView(a, items, t('concepts.review'));
		const changed = renamed(prevLabels, v.label);
		prevLabels = v.label;
		if (changed.size) {
			freshZones = changed;
			clearTimeout(freshTimer);
			freshTimer = setTimeout(() => (freshZones = new Set()), 1800);
		}
	}

	/** Load the groups (instant, no model call). Names come only when the user asks: nameGroups. */
	async function loadConcepts() {
		const run = ++conceptRun;
		namingSince = null;
		if (!conceptKey) return; // the mode was closed meanwhile
		const scope = project === 'all' ? '' : project;
		const k = clampK(conceptK, inProject.length);
		if (!concepts) conceptStatus = 'loading';
		try {
			const a = await getConcepts(data.pb, scope, k);
			if (run !== conceptRun) return;
			if (!a.enabled) {
				setConcepts(false);
				toast(t('concepts.off'));
				return;
			}
			applyConcepts(a);
			conceptStatus = a.groups.length ? 'ready' : 'few';
		} catch {
			if (run !== conceptRun) return;
			conceptStatus = concepts?.groups.length ? 'ready' : 'error';
		} finally {
			if (run === conceptRun) retryForVectors(run);
		}
	}

	function retryForVectors(run: number) {
		clearTimeout(unplacedTimer);
		if (concepts && waitsForVectors(concepts) && unplacedTries < 6)
			unplacedTimer = setTimeout(() => {
				if (run !== conceptRun) return;
				unplacedTries++;
				void loadConcepts();
			}, 8000);
	}

	/** The «Ονόμασε ομάδες» button: one model call that names the groups without a name. */
	async function nameGroups() {
		if (conceptStatus === 'naming' || !conceptKey) return;
		const run = ++conceptRun; // invalidate pending loads as well as older naming answers
		const scope = project === 'all' ? '' : project;
		conceptStatus = 'naming';
		namingSince = performance.now();
		clearTimeout(unplacedTimer); // a reload now would drop the answer
		try {
			const named = await nameConcepts(data.pb, scope, clampK(conceptK, inProject.length));
			if (run !== conceptRun) return;
			applyConcepts(named);
			conceptTokens = named.tokens ?? null;
			conceptStatus = 'named';
		} catch (e) {
			if (run !== conceptRun) return;
			conceptStatus = concepts?.groups.length ? 'ready' : 'error';
			toast({ text: e instanceof SmartSearchError && e.kind === 'limit' ? t('concepts.limit') : t('concepts.nameFailed'), tone: 'error' }, 6000);
		} finally {
			if (run === conceptRun) {
				namingSince = null;
				retryForVectors(run);
			}
		}
	}

	// Leaving the map: no late retry or naming answer acts on it.
	let left = false;
	$effect(() => () => {
		left = true;
		clearTimeout(unplacedTimer);
		conceptRun++;
	});

	// The naming bar fills while the model works.
	$effect(() => {
		const since = namingSince;
		if (since === null) {
			namingShare = 0;
			return;
		}
		const tick = () => (namingShare = namingProgress(performance.now() - since));
		tick();
		const id = setInterval(tick, 250);
		return () => clearInterval(id);
	});

	// New images, a crop, a move (here or on another device), another map or another number of
	// groups: group again. A note or tag edit does not.
	const conceptKey = $derived(
		conceptsOn && canConcepts ? `${project}|${clampK(conceptK, inProject.length)}|${conceptKeyOf(inProject)}` : ''
	);
	$effect(() => {
		clearTimeout(unplacedTimer);
		unplacedTries = 0;
		if (!conceptKey) {
			conceptRun++;
			namingSince = null;
			return;
		}
		untrack(() => void loadConcepts());
	});

	const writeGroup = groupWriter(async (id, anchor) => {
		await data.pb.collection('inspirations').update(id, { group_with: anchor });
		// Keep every confirmed write, even if a newer queued intent later fails.
		const now = items.find((i) => i.id === id);
		if (now) setItem({ ...now, group_with: anchor });
	});

	/** «Δεν ταιριάζει»: the image pins itself (a group of one), so it moves to «Για έλεγχο». */
	async function markNotFit(item: Inspiration, from: From = {}) {
		if (cview?.zoneOf.get(item.id) === REVIEW) {
			board?.restore(item.id, from);
			return;
		}
		if (uploading.has(item.id)) {
			board?.restore(item.id, from);
			toast(t('map.stillUploading'));
			return;
		}
		const prev = item.group_with ?? '';
		board?.restore(item.id, {});
		if (concepts)
			applyConcepts({
				...concepts,
				groups: concepts.groups.map((x) => ({ ...x, members: x.members.map((m) => (m.id === item.id ? { ...m, weak: true } : m)) }))
			});
		try {
			if (!(await writeGroup(item.id, item.id))) return;
			toast(
				{
					text: t('concepts.notFitDone'),
					action: {
						label: t('map.undo'),
						run: () =>
							void writeGroup(item.id, prev).catch(
								() => toast({ text: t('concepts.moveFailed'), tone: 'error' }, 6000)
							)
					}
				},
				5000
			);
		} catch {
			toast({ text: t('concepts.moveFailed'), tone: 'error' }, 6000);
			void loadConcepts();
		}
	}

	/** A card dropped on another concept zone stays with that group (by its anchor image);
	 *  on «Για έλεγχο» it does not fit its group. */
	async function moveToGroup(item: Inspiration, key: string, from: From) {
		if (key === REVIEW) return markNotFit(item, from);
		const g = concepts?.groups.find((x) => x.key === key);
		if (!g || (g.anchor === item.id && cview?.zoneOf.get(item.id) !== REVIEW)) {
			board?.restore(item.id, from);
			return;
		}
		if (uploading.has(item.id)) {
			board?.restore(item.id, from);
			toast(t('map.stillUploading'));
			return;
		}
		const prev = item.group_with ?? '';
		const anchor = g.anchor === item.id ? '' : g.anchor;
		// The card flows into the group's place at once; the server's groups follow.
		board?.restore(item.id, {});
		if (concepts) {
			const member = { id: item.id, fit: 0, weak: false, pinned: true };
			applyConcepts({
				...concepts,
				groups: concepts.groups.map((x) => ({
					...x,
					members: x.key === key ? [...x.members.filter((m) => m.id !== item.id), member] : x.members.filter((m) => m.id !== item.id)
				}))
			});
		}
		try {
			if (!(await writeGroup(item.id, anchor))) return;
			const label = cview?.label.get(key) || g.name;
			toast(
				{
					text: t('concepts.moved', { name: label }),
					action: {
						label: t('map.undo'),
						run: () =>
							void writeGroup(item.id, prev).catch(
								() => toast({ text: t('concepts.moveFailed'), tone: 'error' }, 6000)
							)
					}
				},
				5000
			);
		} catch {
			toast({ text: t('concepts.moveFailed'), tone: 'error' }, 6000);
			void loadConcepts(); // the server's groups replace the card's optimistic place
		}
	}

	/** The panel's «Ομάδα» field: only for an image that is in a group or in «Για έλεγχο». */
	function panelConcept(item: Inspiration) {
		const zone = cview?.zoneOf.get(item.id);
		const group = cview?.groupOf.get(item.id);
		if (!cview || !zone || !group) return undefined;
		return {
			label: cview.label.get(zone) ?? '',
			review: zone === REVIEW,
			groupLabel: cview.label.get(group) || t('concepts.group'),
			onnotfit: () => void markNotFit(item),
			onfit: () => void moveToGroup(item, group, {})
		};
	}

	// ------------------------------------------------------------ Selection

	let selectedId = $state<string | null>(null);
	let focusNote = $state(false);
	let innerWidth = $state(1280);
	let innerHeight = $state(800);
	/** Phone: the panel sheet at (nearly) full height. */
	let sheetTall = $state(false);

	const selIndex = $derived(selectedId ? filtered.findIndex((i) => i.id === selectedId) : -1);
	/** The panel's image. One that left the view while open (moved to another project, filtered out,
	 *  dropped by a reload of this project's rows) stays in the panel until it is closed, so its
	 *  pending edits keep their retry. */
	let held = $state.raw<Inspiration | null>(null);
	const selected = $derived.by(() => {
		if (!selectedId) return null;
		const it = selIndex >= 0 ? filtered[selIndex] : itemsById.get(selectedId);
		return it ?? (held?.id === selectedId ? held : null);
	});
	$effect(() => {
		held = selected;
	});

	/** What a search and a highlighted tag leave, in stepping order (best first for a search by
	 *  meaning); null when neither narrows the view. The board dims the rest, so it keeps its shape. */
	/** In concept mode a highlighted chip is a group: step through it in board order. */
	const resultView = $derived(
		cview && highlight ? boardItems.map((i) => ({ id: i.id, tags: [cview.zoneOf.get(i.id) ?? ''] })) : filtered
	);
	const results = $derived(
		resultIds(resultView, { matches, ranked: byMeaning && meaning ? meaning.ids : null, tag: highlight })
	);
	const resultPos = $derived(results && selectedId ? results.indexOf(selectedId) : -1);
	/** ‹ › in the panel follow the results while the selected card is one of them. */
	const navIds = $derived(resultPos >= 0 && results ? results : filtered.map((i) => i.id));
	const navPos = $derived(selectedId ? navIds.indexOf(selectedId) : -1);

	function stepResult(dir: -1 | 1) {
		if (!results?.length) return;
		const i = resultPos < 0 ? (dir > 0 ? 0 : results.length - 1) : (resultPos + dir + results.length) % results.length;
		select(results[i]);
	}

	function clearSearch() {
		search = '';
		meaning = null;
		highlight = null;
	}
	const panelOpen = $derived(!!selected && !!data.userId);
	const rightInset = $derived(panelOpen && innerWidth > MOBILE ? PANEL_W : 0);
	/** Phone: screen px at the bottom covered by the panel sheet (75dvh, or nearly all when tall). */
	const bottomInset = $derived(panelOpen && innerWidth <= MOBILE ? Math.round(innerHeight * (sheetTall ? 1 : 0.75)) : 0);

	let board = $state<ReturnType<typeof Board>>();
	let panel = $state<ReturnType<typeof InspirationPanel>>();

	function select(id: string | null, opts: { focus?: boolean } = {}) {
		selectedId = id;
		focusNote = !!opts.focus;
		// The panel may now cover the card: pan it into view once the inset is known.
		if (id) void tick().then(() => board?.reveal(id));
	}

	// `?i=<id>` (old /i/<id> links, the save form, home cards) opens that image's panel once it is here;
	// then the param goes, so a later close or step is not undone.
	$effect(() => {
		const url = page.shallow?.url ?? page.url;
		const want = url.searchParams.get('i');
		const it = want ? items.find((i) => i.id === want) : undefined;
		if (!it) return;
		untrack(() => {
			if (level && it.level !== level) level = '';
			select(it.id, { focus: !it.note });
			const next = new URL(url.href);
			next.searchParams.delete('i');
			replaceState(next, page.state);
		});
	});

	/** A similar image was pressed in the panel: open it here, switching project or level if needed. */
	async function pickSimilar(id: string) {
		// The map holds one project's rows: an image of another project is asked for by id.
		// Store the open image's edits first: the switch below may close its panel.
		if (panel && !(await panel.save())) return;
		const it = items.find((i) => i.id === id) ?? (await getInspiration(data.pb, id).catch(() => null));
		if (!it) return void goto(`/i/${id}`);
		const shown = project === 'all' || (project === 'none' ? it.project_id === null : it.project_id === project);
		if (!shown) {
			const to = it.project_id ?? 'none';
			highlight = null;
			await goto(`/map?project=${encodeURIComponent(to)}`, { replace: true, reset: false });
		}
		if (level && it.level !== level) level = '';
		await tick();
		select(id);
	}

	function step(dir: -1 | 1) {
		if (navPos < 0) return;
		const next = navIds[navPos + dir];
		if (!next) return;
		select(next);
	}

	// ---------------------------------------------------------------- Toasts

	let toasts = $state<Toast[]>([]);
	let toastSeq = 0;
	const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

	function dismiss(id: number) {
		toasts = toasts.filter((t) => t.id !== id);
		clearTimeout(toastTimers.get(id));
		toastTimers.delete(id);
	}

	function toast(t: Omit<Toast, 'id'> | string, ms = 2800): number {
		const id = ++toastSeq;
		const entry = typeof t === 'string' ? { text: t } : t;
		toasts = [...toasts, { ...entry, id }].slice(-4);
		if (ms) toastTimers.set(id, setTimeout(() => dismiss(id), ms));
		return id;
	}

	const errText = (err: unknown, fallback: string) => (err instanceof Error && err.message ? err.message : fallback);

	// ------------------------------------------------------------ Adding

	let fileInput = $state<HTMLInputElement | null>(null);
	/** Where images picked in the file dialog go; null = centre of the view. */
	let pickSpot: Spot | null = null;
	let isMac = $state(true);
	const mod = $derived(isMac ? '⌘' : 'Ctrl+');

	function pickFiles(spot: Spot | null = null) {
		if (!data.userId) {
			toast({ text: t('map.signInToAdd'), tone: 'error' }, 5000);
			return;
		}
		pickSpot = spot;
		if (fileInput) {
			fileInput.value = '';
			fileInput.click();
		}
	}

	function onFilesPicked(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const files = [...(input.files ?? [])];
		const spot = pickSpot ?? board?.centreSpot() ?? { x: 0, y: 0, zone: null };
		pickSpot = null;
		if (files.length) void addFiles(files, spot);
	}

	type Retry = { ids: string[]; at: { x: number; y: number }[]; projectId: string | null; level: string | null };
	/** Ids of cards whose image is still uploading (shown faded; the panel waits for them). */
	let uploading = $state.raw<Set<string>>(new Set());
	const UPLOADS_AT_ONCE = 3;

	/** Show every image at once where it was added, under its final id, and upload in the background
	 *  (3 at a time). A failed upload takes its card away again, says why and offers to try again. */
	async function addFiles(files: File[], spot: Spot, retry?: Retry) {
		const userId = data.userId;
		if (!userId) {
			toast({ text: t('map.signInToAdd'), tone: 'error' }, 5000);
			return;
		}
		// A new image must be visible where it lands: clear what would hide or fade it.
		search = '';
		const zoneTag = cview ? null : spot.zone; // a concept zone is a group, not a tag
		if (highlight && highlight !== zoneTag) highlight = null;
		// A retry keeps the first try's ids (a save the server stored but could not confirm is not made
		// twice), places, project and level.
		const projectId = retry ? retry.projectId : newProjectId;
		const tags = zoneTag ? [zoneTag] : [];
		const lvl = retry ? retry.level : level || null;
		const cols = Math.ceil(Math.sqrt(files.length));
		const queue: { id: string; file: File }[] = [];
		const spots = new Map<string, { x: number; y: number }>();
		const now = new Date().toISOString();
		files.forEach((file, i) => {
			// Stored after all (a reload or the live feed brought it back): nothing to retry.
			if (retry && items.some((it) => it.id === retry.ids[i])) return;
			try {
				checkImage(file, true);
			} catch (err) {
				const name = file.name && file.name !== 'image.png' ? `${file.name}: ` : '';
				toast({ text: name + errText(err, t('map.imageNotSaved')), tone: 'error' }, 8000);
				return;
			}
			const id = retry?.ids[i] ?? newId();
			const x = retry?.at[i]?.x ?? spot.x + (i % cols) * (size + CARD_GAP);
			const y = retry?.at[i]?.y ?? spot.y + Math.floor(i / cols) * (size * 0.9 + CARD_GAP);
			localUrls = { ...localUrls, [id]: URL.createObjectURL(file) };
			board?.place(id, x, y);
			spots.set(id, { x, y });
			const row: Inspiration = {
				id, project_id: projectId, image_path: '', source_url: null, source_title: null, source_project: null, image_url: null,
				crop: null, note: '', tags, level: lvl, regions: [], suggestion: null, colors: [], group_with: '', created_at: now, updated_at: now
			};
			pendingRows.set(id, row);
			items = [row, ...items];
			queue.push({ id, file });
		});
		if (!queue.length) return;
		uploading = new Set([...uploading, ...queue.map((q) => q.id)]);
		const first = queue[0].id;
		const busy = toast({ text: queue.length > 1 ? t('map.uploadingMany', { n: queue.length }) : t('map.uploadingOne'), tone: 'busy' }, 0);
		let added = 0;
		const failed: { id: string; file: File; err: unknown }[] = [];

		const stored = (id: string, row: Inspiration) => {
			// Keep edits made meanwhile on the board (e.g. a retag); take the server's file name.
			const cur = items.find((i) => i.id === id);
			const merged = cur ? { ...row, tags: cur.tags, project_id: cur.project_id, level: cur.level } : row;
			if (pendingRows.has(id)) pendingRows.set(id, merged);
			setItem(merged);
			added++;
			if (id === first && selectedId === null) select(id, { focus: true });
		};
		const upload = async ({ id, file }: { id: string; file: File }) => {
			try {
				stored(id, await createInspiration(data.pb, userId, file, { id, project_id: projectId, tags, level: lvl }));
			} catch (err) {
				// The answer may have been lost after the server stored it (a retry then meets its own id).
				const row = await getInspiration(data.pb, id).catch(() => null);
				if (row) return stored(id, row);
				pendingRows.delete(id);
				items = items.filter((i) => i.id !== id);
				board?.forget(id);
				URL.revokeObjectURL(localUrls[id]);
				const { [id]: _, ...rest } = localUrls;
				localUrls = rest;
				failed.push({ id, file, err });
			} finally {
				const next = new Set(uploading);
				next.delete(id);
				uploading = next;
				// The row stays in pendingRows until a reload contains it (the effect at the top drops it): a reload
				// that started before this upload ended must not drop the card.
			}
		};
		const work = [...queue];
		await Promise.all(
			Array.from({ length: Math.min(UPLOADS_AT_ONCE, work.length) }, async () => {
				for (let job = work.shift(); job; job = work.shift()) await upload(job);
			})
		);
		dismiss(busy);
		if (failed.length) {
			// One message for the whole batch (the toast list is short), with one Retry for every failed file:
			// the files are still in memory and go back where they were.
			const f = failed[0];
			const name = f.file.name && f.file.name !== 'image.png' ? `${f.file.name}: ` : '';
			const again: Retry = { ids: failed.map((x) => x.id), at: failed.map((x) => spots.get(x.id) ?? spot), projectId, level: lvl };
			toast(
				{
					text: failed.length === 1 ? name + errText(f.err, t('map.imageNotSaved')) : t('map.notSavedMany', { n: failed.length }),
					tone: 'error',
					action: { label: t('item.retry'), run: () => void addFiles(failed.map((x) => x.file), spot, again) }
				},
				15000
			);
		}
		if (added > 1) toast(t('map.added', { n: added }));
		// Reload only when nothing else is uploading (pending rows survive a reload anyway).
		if (added && !uploading.size) void reloadData();
	}

	function onPaste(e: ClipboardEvent) {
		if (isTyping(e.target) || isTyping(document.activeElement)) return;
		const files: File[] = [];
		for (const it of e.clipboardData?.items ?? []) {
			if (it.kind !== 'file' || !it.type.startsWith('image/')) continue;
			const f = it.getAsFile();
			if (f) files.push(f);
		}
		if (!files.length) return;
		e.preventDefault();
		menu = null;
		void addFiles(files, board?.pointerSpot() ?? { x: 0, y: 0, zone: null });
	}

	/** «Επικόλληση εδώ»: read an image from the clipboard (needs permission; falls back to a hint). */
	async function pasteAt(spot: Spot) {
		try {
			const entries = await navigator.clipboard.read();
			const files: File[] = [];
			for (const entry of entries) {
				const type = entry.types.find((t) => t.startsWith('image/'));
				if (!type) continue;
				const blob = await entry.getType(type);
				files.push(new File([blob], `paste.${type.split('/')[1]}`, { type }));
			}
			if (!files.length) {
				toast(t('map.noClipboardImage'));
				return;
			}
			await addFiles(files, spot);
		} catch {
			toast(t('map.pressPaste', { mod }), 4000);
		}
	}

	// ------------------------------------------------------------ Organising

	type From = { x?: number; y?: number; fx?: number | null; fy?: number | null };

	async function rezone(item: Inspiration, tag: string, from: From) {
		if (uploading.has(item.id)) {
			board?.restore(item.id, from);
			toast(t('map.stillUploading'));
			return;
		}
		const prev = item.tags ?? [];
		const next = [tag, ...prev.filter((t) => t !== tag)];
		setItem({ ...item, tags: next });
		try {
			setItem(await updateInspiration(data.pb, item.id, { tags: next }));
			toast({ text: `+ #${tag}`, action: { label: t('map.undo'), run: () => void undoRezone(item.id, tag, prev, from) } }, 5000);
		} catch (err) {
			setItem(item);
			toast({ text: errText(err, t('map.tagNotSaved')), tone: 'error' }, 6000);
		}
	}

	/** Undo only the retag: later tag edits stay. */
	/** Auto layout, with an undo when it moved cards that were placed by hand. */
	async function layoutAgain() {
		const undo = await board?.autoLayout();
		if (undo) toast({ text: t('map.laidOut'), action: { label: t('map.undo'), run: undo } }, 8000);
	}

	async function undoRezone(id: string, tag: string, prev: string[], from: From) {
		const cur = items.find((i) => i.id === id);
		if (!cur) return;
		const rest = (cur.tags ?? []).filter((t) => t !== tag);
		const at = prev.indexOf(tag);
		const tags = at < 0 ? rest : [...rest.slice(0, at), tag, ...rest.slice(at)];
		setItem({ ...cur, tags });
		board?.restore(id, from);
		try {
			setItem(await updateInspiration(data.pb, id, { tags }));
		} catch (err) {
			setItem(cur);
			toast({ text: errText(err, t('map.undoFailed')), tone: 'error' }, 6000);
		}
	}

	async function copyTo(id: string, projectId: string | null) {
		const userId = data.userId;
		if (!userId) return;
		try {
			await copyInspiration(data.pb, userId, id, projectId);
			onCopied(projectId ? (data.projects.find((p) => p.id === projectId)?.name ?? null) : null);
		} catch (err) {
			toast({ text: errText(err, t('map.copyFailed')), tone: 'error' }, 6000);
		}
	}

	function onCopied(projectName: string | null) {
		toast(projectName ? t('map.copiedTo', { name: projectName }) : t('map.copiedNoProject'));
		void reloadData();
	}

	function onDeleted(id: string) {
		items = items.filter((i) => i.id !== id);
		if (selectedId === id) select(null);
		board?.forget(id);
		toast(t('map.imageDeleted'));
	}

	/** The images of a tag, or of a concept group in concept mode (board order); null = every image. */
	function listFor(tag: string | null): Inspiration[] {
		if (!cview) return viewerList(filtered, tag);
		return tag === null ? boardItems : boardItems.filter((i) => cview.zoneOf.get(i.id) === tag);
	}
	/** Full-screen viewer: the expand button on a card or on the panel image, or Space on the selected one.
	 *  Opening limits it to the image's zone: its first tag, or its concept group. */
	const viewer = new BoardViewer(listFor, (id) => (cview ? cview.zoneOf.get(id) : items.find((i) => i.id === id)?.tags?.[0]));
	const viewTags = $derived(chips.map((s) => ({ ...s, color: chipColors.get(s.tag)?.dark })));
	// The shown image left the list (its tag removed, deleted, filtered out): show it among every
	// image when it still exists, else close the viewer so the map keys work again.
	$effect(() => viewer.heal());
	/** Images of the same project that look like the one in the viewer (no model call: stored vectors).
	 *  Asked for with the «Παρόμοιες» button; asking ends when the viewer closes. */
	let viewSimilar = $state<{ id: string; src: string }[]>([]);
	let simAsked = $state(false);
	let similarRun = 0;
	$effect(() => {
		if (!viewer.item) simAsked = false;
	});
	$effect(() => {
		const id = viewer.id;
		const run = ++similarRun;
		viewSimilar = []; // the previous image's strip must not stay clickable while this one loads
		if (!id || !smart.embed || !simAsked) return;
		void similarTo(data.pb, id, 'project', 3)
			.then((r) => {
				if (run !== similarRun) return;
				// Only images this map has loaded: they open in the viewer at once.
				viewSimilar = r.results.flatMap((h) => {
					const it = untrack(() => items.find((i) => i.id === h.id));
					const src = it ? thumbUrl(urlOf(it)) : null;
					return it && src ? [{ id: it.id, src }] : [];
				});
			})
			.catch(() => {
				if (run === similarRun) viewSimilar = [];
			});
	});
	/** The card shows the new crop at once; if the server refuses, the old one comes back. */
	/** Crop saves of one row run one after another, so the server ends with the last crop chosen. */
	const cropQueue = new Map<string, Promise<void>>();
	/** Newest crop chosen per row: only its answer (or failure) updates the card. */
	const cropSeq = new Map<string, number>();
	/** Last crop the server confirmed per row, for a rollback. */
	const cropSaved = new Map<string, Crop | null>();

	function saveCrop(item: Inspiration, crop: Crop | null): Promise<void> {
		const seq = (cropSeq.get(item.id) ?? 0) + 1;
		cropSeq.set(item.id, seq);
		if (!cropSaved.has(item.id)) cropSaved.set(item.id, item.crop);
		setItem({ ...item, crop });
		const run = async () => {
			if (cropSeq.get(item.id) !== seq) return; // a newer crop is queued: skip this one
			try {
				const row = await updateInspiration(data.pb, item.id, { crop });
				cropSaved.set(item.id, row.crop);
				if (cropSeq.get(item.id) !== seq) return;
				const cur = items.find((i) => i.id === item.id);
				// Keep the server's updated_at: an older live echo (e.g. an autosave) then cannot undo the crop.
				if (cur) setItem({ ...cur, crop: row.crop, updated_at: row.updated_at });
				toast(crop ? t('map.cropSaved') : t('map.cropRemoved'));
				// The groups asked for at the click saw the old crop; now the server lists the image as
				// waiting for its new vector, and the retries follow it.
				if (conceptKey && !left) {
					unplacedTries = 0;
					void loadConcepts();
				}
			} catch (err) {
				if (cropSeq.get(item.id) !== seq) return;
				const cur = items.find((i) => i.id === item.id);
				if (cur) setItem({ ...cur, crop: cropSaved.get(item.id) ?? null });
				toast({ text: errText(err, t('map.cropNotSaved')), tone: 'error' }, 6000);
			}
		};
		const next = (cropQueue.get(item.id) ?? Promise.resolve()).then(run);
		cropQueue.set(item.id, next);
		return next;
	}

	/** An autosave of the panel: take only the fields the panel edits (a crop saved meanwhile stays). */
	function onPanelSaved(row: Inspiration) {
		const cur = items.find((i) => i.id === row.id);
		if (!cur) return;
		const { note, tags, level, regions, project_id, suggestion, source_project, updated_at } = row;
		setItem({ ...cur, note, tags, level, regions, project_id, suggestion, source_project, updated_at });
	}

	/** The card goes at once; if the server refuses, it comes back. */
	async function remove(id: string) {
		const row = items.find((i) => i.id === id);
		if (!row) return;
		items = items.filter((i) => i.id !== id);
		if (selectedId === id) select(null);
		try {
			await deleteInspiration(data.pb, id);
			board?.forget(id);
			toast(t('map.imageDeleted'));
		} catch (err) {
			if (!items.some((i) => i.id === id)) items = [row, ...items];
			toast({ text: errText(err, t('map.deleteFailed')), tone: 'error' }, 6000);
		}
	}

	// ----------------------------------------------------------------- Menus

	type Menu =
		| { view: 'canvas'; x: number; y: number; spot: Spot }
		| { view: 'card' | 'copy' | 'delete'; x: number; y: number; id: string };

	let menu = $state<Menu | null>(null);
	let switcherOpen = $state(false);
	let filtersOpen = $state(false);

	function onContext(c: BoardContext) {
		menu =
			c.kind === 'card'
				? { view: 'card', x: c.clientX, y: c.clientY, id: c.id }
				: { view: 'canvas', x: c.clientX, y: c.clientY, spot: c.spot };
	}

	function act(fn: () => void) {
		return () => {
			menu = null;
			fn();
		};
	}

	const menuModel = $derived.by((): { title?: string; onback?: () => void; items: MenuItem[] } | null => {
		const m = menu;
		if (!m) return null;
		if (m.view === 'canvas') {
			const spot = m.spot;
			return {
				items: [
					{ label: t('map.menuNewHere'), icon: 'image', kbd: 'N', onselect: act(() => pickFiles(spot)) },
					{ label: t('map.menuPasteHere'), icon: 'paste', kbd: `${mod}V`, onselect: act(() => void pasteAt(spot)) },
					{ label: t('map.menuFit'), icon: 'fit', kbd: 'F', onselect: act(() => board?.fit()) }
				]
			};
		}
		const id = m.id;
		const back = () => (menu = { ...m, view: 'card' });
		if (m.view === 'copy') {
			return {
				title: t('map.menuCopyTitle'),
				onback: back,
				items: [
					...data.projects
						.filter((p) => !p.archived)
						.map((p) => ({ label: p.name, onselect: act(() => void copyTo(id, p.id)) })),
					{ label: t('common.noProject'), onselect: act(() => void copyTo(id, null)) }
				]
			};
		}
		if (m.view === 'delete') {
			return {
				title: t('map.menuDeleteTitle'),
				onback: back,
				items: [
					{ label: t('map.menuDeleteForever'), icon: 'trash', danger: true, onselect: act(() => void remove(id)) },
					{ label: t('common.cancel'), onselect: () => (menu = null) }
				]
			};
		}
		return {
			items: [
				{ label: t('map.menuOpen'), icon: 'open', onselect: act(() => select(id)) },
				{ label: t('map.menuCopyTo'), icon: 'copy', more: true, onselect: () => (menu = { ...m, view: 'copy' }) },
				{ label: t('common.delete'), icon: 'trash', danger: true, more: true, onselect: () => (menu = { ...m, view: 'delete' }) }
			]
		};
	});

	// -------------------------------------------------------------- Keyboard

	function onKey(e: KeyboardEvent) {
		if (viewer.id) return; // the full-screen viewer handles its own keys
		if (e.key === 'Escape') {
			// First Esc leaves the field (e.g. the note focused after adding); the next one closes.
			if (isTyping(e.target)) {
				if (!e.defaultPrevented && e.target instanceof HTMLElement && !e.target.closest('.menu, .pop')) e.target.blur();
				return;
			}
			if (menu) menu = null;
			else if (switcherOpen) switcherOpen = false;
			else if (filtersOpen) filtersOpen = false;
			else if (selectedId) void (panel ? panel.close() : select(null));
			else if (highlight) highlight = null;
			else return;
			e.preventDefault();
			return;
		}
		if (e.metaKey || e.ctrlKey || e.altKey || e.repeat && e.code !== 'ArrowLeft' && e.code !== 'ArrowRight') return;
		if (isTyping(e.target) || menu || switcherOpen || filtersOpen) return;
		const t = e.target as HTMLElement | null;
		// e.code, so the keys also work with a Greek keyboard layout.
		if (e.code === 'KeyN') pickFiles(null);
		else if (e.code === 'KeyF') board?.fit();
		else if (e.code === 'KeyL') void layoutAgain();
		else if (e.code === 'KeyG' && canConcepts) void toggleConcepts();
		// Space on a focused control (a result arrow, Retry, Undo) presses that control, as everywhere else.
		else if (e.code === 'Space' && selected && !uploading.has(selected.id) && !t?.closest('button:not(.node), a[href], input, select, summary, label')) viewer.open(selected.id);
		else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && selected && t?.getAttribute('type') !== 'range') {
			step(e.key === 'ArrowLeft' ? -1 : 1);
		} else return;
		e.preventDefault();
	}

	// ------------------------------------------------------------ Live (SSE)

	/** Fold a change made elsewhere (another tab or device) into the board. Own saves come back too;
	 *  applyEvent ignores those unless they are newer than what is shown. */
	async function onLive(e: RecordSubscription<RecordModel>) {
		// The map holds one project's rows: a row of another project is left out, unless it is shown
		// (it moved away: the update hides it).
		// The cached rows (and tags) are now old, of this project or another: the next load asks the server.
		forceNextLoad();
		const scope = data.positionsScope;
		const own = scope === 'all' || (e.record.project_id || 'none') === scope;
		if (!own && !itemsById.has(e.record.id)) return;
		// Apply first, then fetch a thumbnail: a delete that arrives meanwhile must not be undone.
		const next = applyEvent(items, e);
		if (next === items) return;
		items = next;
		if (e.action === 'delete' && selectedId === e.record.id) select(null);
		// A new row, or one that moved into this project: its image url is not known yet.
		if (e.action !== 'delete' && !data.urls[e.record.image] && !liveUrls[e.record.image]) {
			try {
				const urls = await imageUrls(data.pb, [toInspiration(e.record)]);
				liveUrls = { ...liveUrls, ...urls }; // read liveUrls after the await: parallel creates
			} catch {
				/* no thumbnail until the next reload */
			}
		}
	}

	let projectsTimer: ReturnType<typeof setTimeout> | undefined;
	onMount(() => {
		let off: (() => Promise<void>) | null = null;
		let gone = false;
		subscribeLive(data.pb, {
			inspiration: (e) => void onLive(e),
			// Projects change rarely: reload the data (names, counts) once a burst settles.
			project: () => {
				clearTimeout(projectsTimer);
				projectsTimer = setTimeout(() => void reloadData(), 300);
			}
		})
			.then((u) => {
				if (gone) void u();
				else off = u;
			})
			.catch(() => {
				/* live updates are a bonus: the board works without them */
			});
		return () => {
			gone = true;
			clearTimeout(projectsTimer);
			void off?.();
		};
	});

	// ------------------------------------------------------------- Lifecycle

	onMount(() => {
		isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
		try {
			const raw = localStorage.getItem(LS_KEY);
			if (raw) {
				const v = JSON.parse(raw) as { size?: unknown; notesOn?: unknown };
				if (typeof v.size === 'number' && Number.isFinite(v.size)) size = clamp(Math.round(v.size), SIZE_MIN, SIZE_MAX);
				if (typeof v.notesOn === 'boolean') notesOn = v.notesOn;
			}
		} catch {
			/* storage unavailable: keep the defaults */
		}
		prefsLoaded = true;
		return () => {
			for (const t of toastTimers.values()) clearTimeout(t);
			for (const u of Object.values(localUrls)) URL.revokeObjectURL(u);
		};
	});

	$effect(() => {
		const prefs = { size, notesOn };
		if (!prefsLoaded) return;
		try {
			localStorage.setItem(LS_KEY, JSON.stringify(prefs));
		} catch {
			/* ignore */
		}
	});

	const boardEmpty = $derived(inProject.length === 0);
	const hint = $derived(filtered.length < 3 && !boardEmpty ? t('map.hintPaste', { mod }) : null);
</script>

<svelte:head>
	<title>{projectName} · Moodboard</title>
</svelte:head>

<svelte:window bind:innerWidth bind:innerHeight onkeydown={onKey} onpaste={onPaste} />

<div class="page">
	<BoardHeader
		current={project}
		currentName={projectName}
		{options}
		onproject={selectProject}
		bind:search
		bind:level
		bind:switcherOpen
		bind:filtersOpen
		tags={chips}
		colors={chipColors}
		{highlight}
		ontoggletag={toggleTag}
		{byMeaning}
		{meaningBusy}
		onmeaningtoggle={() => void toggleMeaning()}
		onmeaning={() => void runMeaning()}
	>
		{#snippet actions()}
			{#if project !== 'all' && project !== 'none'}
				{#key project}<ShareMenu pb={data.pb} projectId={project} />{/key}
			{/if}
		{/snippet}
	</BoardHeader>

	{#if chips.length || canConcepts}
		<div class="tagrow">
			{#if canConcepts}
				<!-- The zones come from the tags or from the concept groups; the chips follow. -->
				<div class="modes" role="group" aria-label={t('concepts.groupBy')}>
					<button
						type="button"
						class="mode"
						aria-pressed={!conceptsOn}
						title={t('concepts.tipOff')}
						onclick={() => conceptsOn && setConcepts(false)}>{t('common.tags')}</button
					>
					<button
						type="button"
						class="mode"
						aria-pressed={conceptsOn}
						title={t('concepts.tipOn')}
						onclick={() => !conceptsOn && void toggleConcepts()}>{t('concepts.toggle')}</button
					>
				</div>
			{/if}
			<TagChips tags={chips} colors={chipColors} {highlight} ontoggle={toggleTag} />
		</div>
	{/if}

	<div class="body">
		{#if data.error}
			<p class="msg">{t('common.loadError', { error: data.error })}</p>
		{:else}
			<Board
				bind:this={board}
				pb={data.pb}
				items={boardItems}
				{urlOf}
				colors={boardColors}
				{size}
				{notesOn}
				selectedId={panelOpen ? selectedId : null}
				{highlight}
				{matches}
				scope={cview ? `${data.positionsScope}#concepts` : data.positionsScope}
				seed={cview ? {} : data.positions}
				canSave={!cview && !!data.userId}
				zoneOf={conceptZoneOf}
				{zoneRank}
				zoneLabels={cview?.label ?? null}
				zoneTitles={cview?.why ?? null}
				provisional={cview?.provisional}
				fresh={freshZones}
				weak={cview?.weak}
				{rightInset}
				{bottomInset}
				{uploading}
				onselect={(id) => (uploading.has(id) ? toast(t('map.stillUploading')) : select(id))}
				onexpand={(id) => (uploading.has(id) ? toast(t('map.stillUploading')) : viewer.open(id))}
				onbackground={() => {
					if (selectedId) void (panel ? panel.close() : select(null));
				}}
				oncontext={onContext}
				onfiles={(files, spot) => void addFiles(files, spot)}
				onpick={(spot) => pickFiles(spot)}
				onrezone={(item, zone, from) => void (cview ? moveToGroup(item, zone, from) : rezone(item, zone, from))}
				ontoast={(msg) => toast({ text: msg, tone: 'error' }, 5000)}
			/>

			{#if boardEmpty}
				<div class="empty" style:--inset="{rightInset}px">
					<div class="emptybox">
						<svg class="emptyart" viewBox="0 0 96 64" aria-hidden="true">
							<rect x="6" y="14" width="34" height="42" rx="3" />
							<rect x="30" y="6" width="40" height="30" rx="3" />
							<rect x="52" y="28" width="38" height="30" rx="3" />
						</svg>
						<h1>{project === 'all' ? t('map.emptyBoard') : t('map.emptyProject', { name: projectName })}</h1>
						<p>{@html t('map.emptyHint', { kbd: `<kbd class="kbd">${mod}V</kbd>` })}</p>
						<div class="emptyacts">
							<button type="button" class="btn primary" onclick={() => pickFiles(null)}>
								<Icon name="plus" size={15} /> {t('map.addImage')} <kbd class="kbd onacc">N</kbd>
							</button>
							<button
								type="button"
								class="btn"
								onclick={() => void pasteAt(board?.centreSpot() ?? { x: 0, y: 0, zone: null })}
							>
								<Icon name="paste" size={15} /> {t('map.paste')}
							</button>
						</div>
					</div>
				</div>
			{:else if filtered.length === 0}
				<div class="empty" style:--inset="{rightInset}px">
					<div class="emptybox small">
						<p>{t('map.noImageLevel')}</p>
						<button type="button" class="btn" onclick={() => (level = '')}>{t('home.allLevels')}</button>
					</div>
				</div>
			{/if}
			{#if results && filtered.length}
				<!-- One result set for search, search by meaning and a highlighted tag: count, step, clear. -->
				<div class="results" style:--inset="{rightInset}px" role="status">
					{#if results.length === 0}
						<span class="rtext">{search.trim() ? t('map.noMatch', { query: search.trim() }) : t('map.resultsNone')}</span>
					{:else}
						<button type="button" class="rbtn" aria-label={t('map.prevResult')} title={t('map.prevResult')} onclick={() => stepResult(-1)}>
							<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
						</button>
						<span class="rtext">
							{resultPos >= 0
								? t('map.resultAt', { n: resultPos + 1, total: results.length })
								: t('map.results', { n: results.length, total: filtered.length })}
						</span>
						<button type="button" class="rbtn" aria-label={t('map.nextResult')} title={t('map.nextResult')} onclick={() => stepResult(1)}>
							<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
						</button>
					{/if}
					<button type="button" class="rclear" onclick={clearSearch}>{t('map.clearSearch')}</button>
				</div>
			{/if}

			{#if !boardEmpty}
				<Dock
					bind:notesOn
					bind:size
					min={SIZE_MIN}
					max={SIZE_MAX}
					{hint}
					inset={rightInset}
					onadd={() => pickFiles(null)}
					onfit={() => board?.fit()}
					onlayout={() => void layoutAgain()}
					{conceptsOn}
					{canConcepts}
					onconcepts={() => void toggleConcepts()}
				/>
			{/if}
			{#if conceptsOn && canConcepts && !boardEmpty}
				<ConceptBar
					k={clampK(conceptK, inProject.length)}
					min={K_MIN}
					max={conceptMax}
					status={conceptStatus}
					groups={concepts?.groups.length ?? 0}
					unplaced={concepts?.unplaced.length ?? 0}
					unnamed={cview?.unnamed ?? 0}
					canName={!!concepts && !!cview && canName(concepts, cview)}
					tokens={conceptTokens}
					progress={namingShare}
					inset={rightInset}
					low={!!results && filtered.length > 0}
					oncommit={(k) => setConcepts(true, k)}
					onname={() => void nameGroups()}
					onclose={() => setConcepts(false)}
				/>
			{/if}
			<Toasts {toasts} inset={rightInset} ondismiss={dismiss} />
		{/if}

		{#if panelOpen && selected && data.userId}
			<div class="panelwrap" class:tall={sheetTall}>
				<button
					type="button"
					class="grab"
					aria-expanded={sheetTall}
					aria-label={sheetTall ? t('map.sheetShrink') : t('map.sheetGrow')}
					onclick={() => (sheetTall = !sheetTall)}
				><span></span></button>
				<InspirationPanel
					bind:this={panel}
					pb={data.pb}
					userId={data.userId}
					item={selected}
					imageUrl={urlOf(selected)}
					projects={data.projects}
					suggestions={data.tags}
					{sourceProjects}
					known={itemsById}
					{urlOf}
					{focusNote}
					onsaved={onPanelSaved}
					oncopied={onCopied}
					onmoved={(to) => toast(t('map.movedTo', { name: data.projects.find((p) => p.id === to)?.name ?? t('common.noProject') }))}
					ondeleted={onDeleted}
					onclose={() => select(null)}
					onprev={navPos > 0 ? () => step(-1) : undefined}
					onnext={navPos >= 0 && navPos < navIds.length - 1 ? () => step(1) : undefined}
					onexpand={() => viewer.open(selected?.id ?? null)}
					onpick={pickSimilar}
					concept={panelConcept(selected)}
				/>
			</div>
		{/if}

		{#if viewer.item}
			{@const item = viewer.item}
			<ImageViewer
				{...viewer.nav(urlOf)}
				src={urlOf(item)}
				gif={isGifUrl(item.image_path)}
				alt={item.note || t('item.alt')}
				sourceUrl={item.source_url}
				crop={item.crop}
				regions={item.regions}
				note={item.note}
				similar={simAsked ? viewSimilar.filter((s) => s.id !== item.id && filtered.some((i) => i.id === s.id)) : null}
				onasksimilar={async () => (simAsked = await needSmart('embed'))}
				onsimilar={(id) => viewer.show(id)}
				tags={viewTags}
				oncrop={(c) => void saveCrop(item, c)}
				onedit={() => {
					viewer.close();
					select(item.id);
				}}
			/>
		{/if}
	</div>
</div>

{#if menu && menuModel}
	<ContextMenu
		x={menu.x}
		y={menu.y}
		items={menuModel.items}
		title={menuModel.title}
		onback={menuModel.onback}
		onclose={() => (menu = null)}
	/>
{/if}

<input bind:this={fileInput} class="file" type="file" accept={ACCEPT} multiple tabindex="-1" aria-hidden="true" onchange={onFilesPicked} />

<style>
	.page {
		position: fixed;
		inset: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg);
		overflow: hidden;
	}
	.tagrow {
		flex: none;
		height: 40px;
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 0 20px;
		background: var(--surface);
		border-bottom: 1px solid var(--line);
		position: relative;
		z-index: 20;
	}
	/* Tags | Concepts: a two-way switch in front of the chips. */
	.modes {
		flex: none;
		display: flex;
		padding: 2px;
		gap: 2px;
		border-radius: 999px;
		background: var(--raised);
		border: 1px solid var(--line);
	}
	.mode {
		padding: 2px 11px;
		border: 0;
		border-radius: 999px;
		background: transparent;
		color: var(--muted);
		font: inherit;
		font-size: 12.5px;
		cursor: pointer;
		transition:
			background-color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
			color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.mode:hover {
		color: var(--text);
	}
	.mode[aria-pressed='true'] {
		background: var(--text);
		color: var(--surface);
	}
	@media (prefers-reduced-motion: reduce) {
		.mode {
			transition: none;
		}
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

	.panelwrap {
		position: absolute;
		top: 0;
		right: 0;
		bottom: 0;
		width: 400px;
		z-index: 25;
		overflow-y: auto;
		overscroll-behavior: contain;
		background: var(--surface);
		border-left: 1px solid var(--line);
		box-shadow: -16px 0 32px -24px rgb(0 0 0 / 0.35);
		animation: slide 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes slide {
		from {
			transform: translateX(24px);
			opacity: 0;
		}
	}

	.empty {
		position: absolute;
		inset: 0 var(--inset, 0px) 0 0;
		display: grid;
		place-items: center;
		padding: 16px;
		pointer-events: none;
	}
	.emptybox {
		pointer-events: auto;
		max-width: 380px;
		text-align: center;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 10px;
	}
	.emptyart {
		width: 96px;
		height: 64px;
		margin-bottom: 8px;
		fill: var(--raised);
		stroke: var(--line-strong);
		stroke-width: 1;
	}
	.emptybox h1 {
		margin: 0;
		font-size: 22px;
		font-weight: 600;
		line-height: 1.25;
		text-wrap: balance;
	}
	.emptybox p {
		margin: 0;
		color: var(--muted);
		font-size: 14px;
		line-height: 1.55;
		text-wrap: pretty;
	}
	.emptyacts {
		display: flex;
		gap: 8px;
		margin-top: 10px;
	}
	.emptyacts .btn {
		min-height: 38px;
	}
	.kbd.onacc {
		background: transparent;
		color: inherit;
		border-color: color-mix(in srgb, var(--on-accent) 45%, transparent);
		margin-left: 2px;
	}
	.emptybox.small {
		flex-direction: row;
		gap: 12px;
		padding: 8px 8px 8px 16px;
		border-radius: var(--r-pill);
		background: var(--raised);
		box-shadow:
			0 12px 32px -12px rgb(0 0 0 / 0.3),
			0 0 0 1px var(--line);
		max-width: none;
	}
	.results {
		position: absolute;
		top: 12px;
		left: calc((100% - var(--inset, 0px)) / 2);
		transform: translateX(-50%);
		z-index: 6;
		display: flex;
		align-items: center;
		gap: 2px;
		max-width: calc(100% - var(--inset, 0px) - 24px);
		padding: 3px 4px 3px 6px;
		border-radius: var(--r-pill);
		background: var(--raised);
		box-shadow:
			0 12px 32px -12px rgb(0 0 0 / 0.3),
			0 0 0 1px var(--line);
		font-size: 13px;
		color: var(--text);
		white-space: nowrap;
		animation: results-in 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes results-in {
		from {
			opacity: 0;
			transform: translate(-50%, -4px);
		}
	}
	.rtext {
		padding: 0 6px;
		overflow: hidden;
		text-overflow: ellipsis;
		font-variant-numeric: tabular-nums;
	}
	.rbtn,
	.rclear {
		display: grid;
		place-items: center;
		min-width: 32px;
		height: 32px;
		padding: 0 6px;
		border: 0;
		border-radius: var(--r-pill);
		background: transparent;
		color: var(--text);
		font: inherit;
		cursor: pointer;
	}
	.rbtn:hover,
	.rclear:hover {
		background: var(--sunk);
	}
	.rbtn svg {
		width: 14px;
		height: 14px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.rclear {
		padding: 0 12px;
		color: var(--accent);
		font-weight: 600;
	}
	@media (prefers-reduced-motion: reduce) {
		.results {
			animation: none;
		}
	}
	.file {
		position: fixed;
		width: 1px;
		height: 1px;
		opacity: 0;
		pointer-events: none;
		left: -10px;
		top: -10px;
	}

	.grab {
		display: none;
	}
	@media (max-width: 640px) {
		.tagrow {
			display: none;
		}
		/* The sheet's handle: a tap makes it (nearly) full height and back. */
		.grab {
			display: grid;
			place-items: center;
			width: 100%;
			height: 22px;
			padding: 0;
			border: 0;
			background: var(--surface);
			border-radius: var(--r-panel) var(--r-panel) 0 0;
			cursor: pointer;
			flex: none;
		}
		.grab span {
			width: 40px;
			height: 4px;
			border-radius: 999px;
			background: var(--line-strong);
		}
		.panelwrap.tall {
			height: calc(100dvh - 12px);
		}
		.panelwrap {
			display: flex;
			flex-direction: column;
			overflow: hidden;
		}
		.panelwrap > :global(.panel) {
			flex: 1;
			min-height: 0;
			height: auto;
		}
		.panelwrap {
			position: fixed;
			top: auto;
			left: 0;
			width: auto;
			height: 75vh;
			height: 75dvh;
			z-index: 45;
			border-left: 0;
			border-radius: var(--r-panel) var(--r-panel) 0 0;
			box-shadow: 0 -16px 40px -16px rgb(0 0 0 / 0.4);
			padding-bottom: env(safe-area-inset-bottom);
			animation-name: sheet;
		}
		@keyframes sheet {
			from {
				transform: translateY(32px);
				opacity: 0;
			}
		}
		.emptyacts {
			flex-direction: column;
			width: 100%;
		}
		.emptyacts .btn {
			justify-content: center;
			min-height: 42px;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.panelwrap {
			animation: none;
		}
	}
</style>
