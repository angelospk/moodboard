<script lang="ts" module>
	export interface Spot {
		/** World coordinates. */
		x: number;
		y: number;
		/** Tag of the zone under the spot, null outside zones. */
		zone: string | null;
	}

	export type Placement = { x?: number; y?: number; fx?: number | null; fy?: number | null };

	export type BoardContext =
		| { kind: 'card'; id: string; clientX: number; clientY: number }
		| { kind: 'canvas'; clientX: number; clientY: number; spot: Spot };
</script>

<script lang="ts">
	import { t } from '#lib/i18n.js';
	// The canvas: cards placed by d3-force around zone anchors, zone rects drawn around their cards,
	// pan / zoom / pinch, card drag (into another zone re-tags it), file drop and saved positions.
	// The simulation writes positions straight to the DOM on each tick; Svelte only renders the lists.
	import { onMount, tick, untrack } from 'svelte';
	import { forceSimulation, type Simulation } from 'd3-force';
	import type PocketBase from 'pocketbase';
	import type { Inspiration } from '#lib/types.js';
	import { deletePosition, savePositions, thumbUrl } from '#lib/inspirations.js';
	import { CardWarmer } from '#lib/prefetch.js';
	import { aspectOf, rememberAspect } from '#lib/aspects.js';
	import {
		anchorForce,
		boundsEqual,
		CARD_GAP,
		carryPlaces,
		fitView,
		groupKey,
		HiLRU,
		HI_MAX_MOUNTED,
		layoutTargets,
		quantizeVisBounds,
		rectCollide,
		sameLayout,
		separateFrom,
		ZONE_PAD,
		zoneBox,
		type CardNode,
		type Group,
		type VisBounds,
		type ZoneColor
	} from './board.js';

	interface Props {
		/** Used only to save positions (with `canSave`); a read-only board needs no client. */
		pb?: PocketBase;
		/** The cards in view (already filtered by project and level). */
		items: Inspiration[];
		urlOf: (i: Inspiration) => string | null;
		colors: Map<string, ZoneColor>;
		size: number;
		notesOn: boolean;
		selectedId: string | null;
		/** Cards whose image is still uploading. */
		uploading?: Set<string>;
		/** Tag whose cards stay bright; the rest fade. */
		highlight: string | null;
		/** Ids that match the search; null = no search. */
		matches: Set<string> | null;
		/** Map scope of the loaded data ('all', 'none' or a project id) and its saved positions. */
		scope: string;
		seed: Record<string, { x: number; y: number }>;
		/** Save card positions through `pb`. Default false: a read-only board. */
		canSave?: boolean;
		/** Screen px on the right covered by the panel (fit and centre avoid it). */
		rightInset: number;
		/** Screen px at the bottom covered by the panel sheet on a phone. */
		bottomInset?: number;
		onselect: (id: string) => void;
		/** Open the full-screen viewer for a card without selecting it. Undefined hides the card's button. */
		onexpand?: (id: string) => void;
		onbackground: () => void;
		/** Without it the browser's own context menu shows. */
		oncontext?: (c: BoardContext) => void;
		/** Without it files cannot be dropped on the board. */
		onfiles?: (files: File[], spot: Spot) => void;
		/** Double-click on empty canvas: add an image there. */
		onpick?: (spot: Spot) => void;
		/** A card was dropped inside another zone; `from` is where it was before the drag. */
		onrezone?: (item: Inspiration, tag: string, from: Placement) => void;
		ontoast?: (msg: string) => void;
		/** The zone of a card; by default its first tag. Concept groups pass the group key. */
		zoneOf?: (item: Inspiration) => string | null;
		/** Place of each zone in the layout, when it must not follow the zone sizes (concept groups:
		 *  a move makes a group bigger, and the zones would trade places). */
		zoneRank?: Map<string, number> | null;
		/** Shown label per zone key, when it is not the key itself (concept groups). */
		zoneLabels?: Map<string, string> | null;
		/** Tooltip per zone key. */
		zoneTitles?: Map<string, string> | null;
		/** Zones whose label is a stand-in until the real name comes. */
		provisional?: Set<string>;
		/** Zones whose label just changed: a short highlight shows what is new. */
		fresh?: Set<string>;
		/** Cards that fit their zone only loosely: drawn faint. */
		weak?: Set<string>;
	}

	let {
		pb,
		items,
		urlOf,
		colors,
		size,
		notesOn,
		selectedId,
		uploading = new Set<string>(),
		highlight,
		matches,
		scope,
		seed,
		canSave = false,
		rightInset,
		bottomInset = 0,
		onselect,
		onexpand,
		onbackground,
		oncontext,
		onfiles,
		onpick,
		onrezone,
		ontoast,
		zoneOf = (i: Inspiration) => i.tags?.[0] ?? null,
		zoneRank = null,
		zoneLabels = null,
		zoneTitles = null,
		provisional = new Set<string>(),
		fresh = new Set<string>(),
		weak = new Set<string>()
	}: Props = $props();

	/** The client to save positions with; none on a read-only board. */
	const store = $derived(canSave ? pb : undefined);
	const warmer = new CardWarmer();

	const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
	const K_MIN = 0.15;
	const AUTO_FIT_MIN = 0.6;
	/** With notes shown, the automatic fit keeps them readable (12.5px notes at ≥ 0.85 ≈ 10.6px). */
	const AUTO_FIT_NOTES = 0.85;
	/** Card padding around the picture (6px each side). */
	const CARD_PAD = 12;
	const K_MAX = 4;
	/** Room the dock takes at the bottom of the canvas, screen px. */
	const DOCK_SPACE = 80;

	let stage = $state<HTMLDivElement | null>(null);
	let view = $state({ x: 0, y: 0, k: 1 });
	let nodes = $state.raw<CardNode[]>([]);
	let dropZone = $state<string | null>(null);
	let fileOver = $state(false);
	let panning = $state(false);

	let byId = new Map<string, CardNode>();
	let members = new Map<string, CardNode[]>();
	/** Target point per card id. */
	let anchors = new Map<string, { x: number; y: number }>();
	const zoneBoxes = new Map<string, { x: number; y: number; w: number; h: number }>();
	const nodeEls = new Map<string, HTMLElement>();
	const zoneEls = new Map<string, HTMLElement>();
	const lastNodePos = new Map<string, { x: number; y: number }>();
	const lastZoneGeom = new Map<string, { x: number; y: number; w: number; h: number; hidden: boolean }>();
	let stageW = $state(1280);
	let stageH = $state(800);
	let cachedStageRect: DOMRect | null = null;
	/** Last known position per node key; survives filter changes and reloads of the same map. */
	const mem = new Map<string, { x?: number; y?: number; fx?: number | null; fy?: number | null }>();
	let seededScope: string | null = null;
	let sim: Simulation<CardNode, undefined> | null = null;
	let ro: ResizeObserver | null = null;
	/** Fit to the cards once the layout settles, until the user moves the view. */
	let autoFit = true;
	let fitPending = true;
	let dragId: string | null = null;
	let reduced = false;
	/** Hidden until the first layout is settled, so the board appears in place instead of drifting. */
	let ready = $state(false);
	/** Bumped when preloading has learnt new picture shapes: the cards not loaded yet (lazy, off screen)
	 *  take their real shape at once instead of 4:3. */
	let shapes = $state(0);
	/** The known shape of a picture; `_version` (the `shapes` counter) makes the card read it again. */
	const shapeOf = (id: string, _version: number) => aspectOf(id);
	/** Until then, a measured size change settles the layout at once instead of animating it. */
	let settleUntil = 0;
	let loadRun = 0;

	const zones = $derived.by(() => {
		const count = new Map<string, number>();
		for (const n of nodes) if (n.zone !== null) count.set(n.zone, (count.get(n.zone) ?? 0) + 1);
		return [...count].map(([tag, n]) => ({ tag, count: n }));
	});

	// Region boxes need room to read; region notes appear when there is more.
	const cardWidth = $derived(size * view.k);
	const showBoxes = $derived(cardWidth >= 200);

	// Sharp layer: cards stay on lightweight 480 px thumbnails on overview open (preventing Retina/Incognito
	// HD floods) and upgrade to hi-res ONLY when the user proactively zooms in — bounded by an LRU cap
	// (HI_MAX_MOUNTED) and cleared after a short debounce when zoomed back out.
	let userZoomed = $state(false);
	let sharp = $state(false);
	let sharpTimer: ReturnType<typeof setTimeout> | undefined;
	let hiClearTimer: ReturnType<typeof setTimeout> | undefined;
	let visTimer: ReturnType<typeof setTimeout> | undefined;
	const hiMounted = new HiLRU(HI_MAX_MOUNTED);
	let hiVersion = $state(0);
	let activeBounds = $state<VisBounds | null>(null);
	onMount(() => () => {
		clearTimeout(sharpTimer);
		clearTimeout(hiClearTimer);
		clearTimeout(visTimer);
	});
	$effect(() => {
		const need = (userZoomed && cardWidth > 360) || cardWidth > 520;
		clearTimeout(sharpTimer);
		clearTimeout(hiClearTimer);
		if (!need) {
			sharp = false;
			hiClearTimer = setTimeout(() => {
				if (hiMounted.clear()) hiVersion++;
				activeBounds = null;
			}, 300);
			return () => clearTimeout(hiClearTimer);
		}
		if (sharp) return;
		sharpTimer = setTimeout(() => (sharp = true), 200);
		return () => clearTimeout(sharpTimer);
	});
	// Throttle and quantize viewport bounds updates (only while sharp) to avoid O(N) checks per wheel frame.
	$effect(() => {
		if (!sharp) {
			clearTimeout(visTimer);
			visTimer = undefined;
			return;
		}
		const next = quantizeVisBounds(view, stageW, stageH, size);
		if (!activeBounds) {
			activeBounds = next;
			return;
		}
		if (boundsEqual(activeBounds, next)) return;
		if (visTimer) return;
		visTimer = setTimeout(() => {
			visTimer = undefined;
			const latest = quantizeVisBounds(view, stageW, stageH, size);
			if (!boundsEqual(activeBounds, latest)) activeBounds = latest;
		}, 120);
	});
	// Update LRU membership in one effect rather than mutating inside template rendering.
	$effect(() => {
		if (!sharp || !activeBounds) return;
		const b = activeBounds;
		let changed = false;
		for (const n of nodes) {
			const nx = n.x ?? 0;
			const ny = n.y ?? 0;
			const hw = n.w * 0.5;
			const hh = n.h * 0.5;
			if (nx + hw >= b.x0 && nx - hw <= b.x1 && ny + hh >= b.y0 && ny - hh <= b.y1) {
				if (hiMounted.touch(n.id)) changed = true;
			}
		}
		if (changed) hiVersion++;
	});
	function wantsHi(n: CardNode): boolean {
		void hiVersion;
		return hiMounted.has(n.id);
	}

	/** The stored thumbnail is not there yet (a card just uploaded): show the full image instead.
	 *  When the full image fails as well, this <img> shows «no image» instead of a broken icon (CSS).
	 *  The mark lives on the element: a card that mounts again tries the network again. */
	function thumbMissing(el: HTMLImageElement, full: string | null) {
		if (full && el.src !== full) el.src = full;
		else el.dataset.broken = '1';
	}

	function hiReady(el: HTMLImageElement) {
		const done = () => (el.dataset.loaded = '1');
		if (el.complete && el.naturalWidth) done();
		el.addEventListener('load', done);
		return () => el.removeEventListener('load', done);
	}
	const showRegionNotes = $derived(cardWidth >= 360);
	/** The region whose note row is under the pointer; its box lights up on the image. */
	let hot = $state<{ id: string; r: number } | null>(null);

	/** Dot grid spacing on screen: 24px × zoom, doubled while it is too dense to read. */
	const grid = $derived.by(() => {
		let s = 24 * view.k;
		while (s < 12) s *= 2;
		return s;
	});

	// ------------------------------------------------------------------ Model

	function estimateH() {
		return Math.round(size * 0.78) + 12;
	}

	/** Shape of the card's picture (crop included), from the cache of shapes seen before. */
	function cardAspect(item: Inspiration): number | undefined {
		const ar = aspectOf(item.id);
		if (!ar) return undefined;
		return item.crop ? (ar * item.crop.w) / item.crop.h : ar;
	}

	/** Picture height of a card at the current size, when its shape is known. */
	function knownBaseH(item: Inspiration): number | undefined {
		const ar = cardAspect(item);
		return ar ? Math.round((size - CARD_PAD) / ar) + CARD_PAD : undefined;
	}

	/** Load the shapes of up to `max` pictures not seen before, for at most `ms`, with bounded
	 *  concurrency and always using lightweight thumbnails. Pending loads are aborted on timeout. */
	function preloadShapes(list: Inspiration[], ms = 1200, max = 150, concurrency = 6): Promise<void> {
		const todo = list.filter((i) => !aspectOf(i.id)).slice(0, max);
		if (!todo.length || typeof Image === 'undefined') return Promise.resolve();
		let next = 0;
		let stopped = false;
		const pending = new Map<HTMLImageElement, () => void>();
		return new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				stopped = true;
				clearTimeout(timer);
				for (const [img, done] of pending) {
					img.onload = null;
					img.onerror = null;
					img.src = '';
					done();
				}
				pending.clear();
				resolve();
			};
			const timer = setTimeout(finish, ms);
			const worker = async () => {
				while (!stopped) {
					const item = todo[next++];
					if (!item) break;
					const src = thumbUrl(urlOf(item));
					if (!src) continue;
					await new Promise<void>((done) => {
						const img = new Image();
						const end = () => {
							img.onload = null;
							img.onerror = null;
							if (!pending.delete(img)) return;
							done();
						};
						pending.set(img, done);
						img.onload = () => {
							if (!stopped && img.naturalWidth && img.naturalHeight) {
								rememberAspect(item.id, img.naturalWidth / img.naturalHeight);
							}
							end();
						};
						img.onerror = end;
						img.src = src;
					});
				}
			};
			const workers = Array.from({ length: Math.min(concurrency, todo.length) }, () => worker());
			void Promise.all(workers).then(finish);
		});
	}

	function groupsOf(list: CardNode[]): Group[] {
		const map = new Map<string, CardNode[]>();
		for (const n of list) {
			const k = groupKey(n.zone);
			const arr = map.get(k);
			if (arr) arr.push(n);
			else map.set(k, [n]);
		}
		const none = groupKey(null);
		const rank = (k: string) => zoneRank?.get(k) ?? Infinity;
		return [...map]
			.map(([key, ns]) => ({ key, nodes: ns }))
			.sort((a, b) =>
				a.key === none
					? 1
					: b.key === none
						? -1
						: zoneRank
							? rank(a.key) - rank(b.key) || a.key.localeCompare(b.key)
							: b.nodes.length - a.nodes.length || a.key.localeCompare(b.key)
			);
	}

	/** Shape of the visible canvas; zones are laid out in rows that match it. */
	function aspect() {
		const el = stage;
		if (!el || !el.clientHeight) return 1.6;
		return Math.max(200, el.clientWidth - rightInset) / Math.max(200, el.clientHeight - DOCK_SPACE);
	}
	let lastAspect = 1.6;

	/** Concept zones keep their places between layouts (see layoutTargets); a new map, a new
	 *  screen shape or «lay out again» clears them. */
	const zoneOrigins = new Map<string, { x: number; y: number }>();

	function refreshAnchors() {
		lastAspect = aspect();
		anchors = layoutTargets(groupsOf(nodes), lastAspect, zoneRank ? zoneOrigins : undefined);
	}

	/** The canvas changed shape a lot (rotation, window resize): lay the zones out for it. */
	function watchStage(el: HTMLElement) {
		const updateRect = () => {
			cachedStageRect = el.getBoundingClientRect();
			stageW = el.clientWidth || cachedStageRect.width || 1280;
			stageH = el.clientHeight || cachedStageRect.height || 800;
		};
		updateRect();
		const obs = new ResizeObserver(() => {
			updateRect();
			const a = aspect();
			if (!nodes.length || Math.abs(Math.log(a / lastAspect)) < 0.25) return;
			zoneOrigins.clear();
			refreshAnchors();
			// The layout changed under the view: fit to it again.
			autoFit = true;
			fitPending = true;
			reheat(0.5);
		});
		obs.observe(el);
		return () => obs.disconnect();
	}

	function rebuild(list: Inspiration[], loadedScope: string) {
		let fresh = false;
		if (seededScope !== loadedScope) {
			// Rows still waiting for the debounce belong to the map we are leaving.
			void flushSaves();
			fresh = true;
			seededScope = loadedScope;
			userZoomed = false;
			if (hiMounted.clear()) hiVersion++;
			activeBounds = null;
			lastNodePos.clear();
			lastZoneGeom.clear();
			mem.clear();
			zoneOrigins.clear();
			for (const [key, p] of Object.entries(seed ?? {})) {
				if (Number.isFinite(p?.x) && Number.isFinite(p?.y)) mem.set(key, { x: p.x, y: p.y, fx: p.x, fy: p.y });
			}
		} else {
			for (const n of nodes) mem.set(n.id, { x: n.x, y: n.y, fx: n.fx, fy: n.fy });
		}

		const old = byId;
		// Only row content changed (a save's answer, a live echo): keep the cards still.
		const settled = !fresh && sameLayout(old, list, zoneOf);
		const next: CardNode[] = list.map((item) => {
			const id = `i:${item.id}`;
			const prev = old.get(id);
			const m = mem.get(id);
			return {
				id,
				item,
				zone: zoneOf(item),
				w: prev?.w ?? size,
				h: prev?.h ?? knownBaseH(item) ?? estimateH(),
				baseH: prev?.baseH ?? knownBaseH(item),
				x: m?.x,
				y: m?.y,
				vx: prev?.vx ?? 0,
				vy: prev?.vy ?? 0,
				fx: m?.fx ?? null,
				fy: m?.fy ?? null
			};
		});
		const added = next.some((n) => !old.has(n.id)) || next.length !== old.size;

		byId = new Map(next.map((n) => [n.id, n]));
		members = new Map();
		zoneBoxes.clear();
		for (const n of next) {
			if (n.zone === null) continue;
			const arr = members.get(n.zone);
			if (arr) arr.push(n);
			else members.set(n.zone, [n]);
		}
		if (zoneRank && zoneOrigins.size) {
			carryPlaces(zoneOrigins, new Map([...old].map(([id, n]) => [id, n.zone])), next);
		}
		lastAspect = aspect();
		anchors = layoutTargets(groupsOf(next), lastAspect, zoneRank ? zoneOrigins : undefined);

		// New cards start on a small spiral around their anchor, so nothing is born far away.
		let k = 0;
		for (const n of next) {
			if (n.x != null && Number.isFinite(n.x) && n.y != null && Number.isFinite(n.y)) continue;
			const a = anchors.get(n.id) ?? { x: 0, y: 0 };
			const ang = k * 2.4;
			n.x = a.x + Math.cos(ang) * 6;
			n.y = a.y + Math.sin(ang) * 6;
			k++;
		}

		nodes = next;
		if (!next.length) {
			sim?.stop();
			ready = true;
			return;
		}
		ensureSim(next);
		if (fresh) {
			autoFit = true;
			ready = false;
			const run = ++loadRun;
			// Learn the shapes of pictures not seen before, then settle the whole layout before the
			// board shows, so it appears in place instead of drifting as the pictures arrive.
			void preloadShapes(list)
				.catch(() => {})
				.then(async () => {
				if (run !== loadRun) return;
				try {
					for (const n of nodes) {
						// The known shape wins over a measure taken while the picture was still a 4:3 box;
						// the notes under it keep their measured height.
						const bh = knownBaseH(n.item);
						if (bh == null) continue;
						n.h = bh + (n.baseH != null ? Math.max(0, n.h - n.baseH) : 0);
						n.baseH = bh;
					}
					shapes++;
					await tick();
					settleNow(nodes.length > 600 ? 60 : 200);
					fit(false);
					fitPending = false;
					settleUntil = performance.now() + 1500;
				} finally {
					// Never leave the board hidden, even if settling failed.
					if (run === loadRun) ready = true;
				}
			});
		} else if (!settled) {
			if (added) fitPending = true;
			reheat(0.5);
		}
	}

	function ensureSim(list: CardNode[]) {
		if (!sim) {
			sim = forceSimulation<CardNode>([])
				.alphaMin(0.004)
				.alphaDecay(0.045)
				.velocityDecay(0.45)
				.force(
					'anchor',
					anchorForce((n) => anchors.get(n.id))
				)
				.force(
					'collide',
					rectCollide(() => dragId)
				)
				.on('tick', onTick);
			sim.stop();
		}
		sim.nodes(list);
	}

	/** Run the layout to rest right now, without motion. */
	function settleNow(ticks = 140) {
		if (!sim || !nodes.length) return;
		refreshAnchors();
		sim.stop();
		sim.alpha(1);
		sim.tick(ticks);
		sim.alpha(0);
		onTick();
	}

	function reheat(alpha: number) {
		if (!sim || !nodes.length) return;
		if (reduced) {
			// No motion: jump straight to the settled layout.
			sim.stop();
			sim.alpha(Math.max(sim.alpha(), alpha));
			sim.tick(140);
			sim.alpha(0);
			onTick();
			if (fitPending && autoFit) {
				fitPending = false;
				fit(false);
			}
			return;
		}
		sim.alpha(Math.max(sim.alpha(), alpha)).restart();
	}

	function placeNode(n: CardNode, el: HTMLElement) {
		const x = n.x ?? 0;
		const y = n.y ?? 0;
		const prev = lastNodePos.get(n.id);
		if (prev && Math.abs(prev.x - x) < 0.05 && Math.abs(prev.y - y) < 0.05) return;
		lastNodePos.set(n.id, { x, y });
		el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
	}

	function drawZone(tag: string) {
		const ms = members.get(tag);
		if (!ms) return;
		const el = zoneEls.get(tag);
		const box = zoneBox(ms, dragId);
		if (box) zoneBoxes.set(tag, box);
		else zoneBoxes.delete(tag);
		if (!el) return;
		const prev = lastZoneGeom.get(tag);
		if (!box) {
			if (!prev || !prev.hidden) {
				lastZoneGeom.set(tag, { x: 0, y: 0, w: 0, h: 0, hidden: true });
				el.style.display = 'none';
			}
			return;
		}
		if (
			prev &&
			!prev.hidden &&
			Math.abs(prev.x - box.x) < 0.1 &&
			Math.abs(prev.y - box.y) < 0.1 &&
			Math.abs(prev.w - box.w) < 0.1 &&
			Math.abs(prev.h - box.h) < 0.1
		) {
			return;
		}
		lastZoneGeom.set(tag, { x: box.x, y: box.y, w: box.w, h: box.h, hidden: false });
		el.style.display = '';
		el.style.transform = `translate(${box.x}px, ${box.y}px)`;
		el.style.width = `${box.w}px`;
		el.style.height = `${box.h}px`;
	}

	function drawZones() {
		for (const tag of members.keys()) drawZone(tag);
	}

	function onTick() {
		for (const n of nodes) {
			const el = nodeEls.get(n.id);
			if (el) placeNode(n, el);
		}
		drawZones();
		if (fitPending && autoFit && sim && sim.alpha() < 0.06) {
			fitPending = false;
			fit(false);
		}
	}

	// ------------------------------------------------------- Element registry

	function onResize(entries: ResizeObserverEntry[]) {
		let changed = false;
		for (const e of entries) {
			const el = e.target as HTMLElement;
			const n = byId.get(el.dataset.id ?? '');
			if (!n) continue;
			const box = e.borderBoxSize?.[0];
			const w = box ? box.inlineSize : el.offsetWidth;
			const h = box ? box.blockSize : el.offsetHeight;
			if (!w || !h) continue;
			const shot = el.querySelector<HTMLElement>('.shot');
			const bh = shot ? shot.offsetHeight + CARD_PAD : h;
			if (Math.abs(w - n.w) > 0.5 || Math.abs(h - n.h) > 0.5 || Math.abs(bh - (n.baseH ?? -1)) > 0.5) {
				n.w = w;
				n.h = h;
				n.baseH = bh;
				changed = true;
			}
		}
		if (!changed) return;
		if (!ready) return; // the first layout runs once the shapes are known
		if (performance.now() < settleUntil) {
			// Still the first moment after the board appeared: fix it in place, no drift.
			settleNow();
			if (autoFit) fit(false);
			return;
		}
		refreshAnchors();
		drawZones();
		reheat(0.3);
	}

	function registerCard(id: string) {
		return (el: HTMLElement) => {
			nodeEls.set(id, el);
			lastNodePos.delete(id);
			const n = byId.get(id);
			if (n) placeNode(n, el);
			ro ??= new ResizeObserver(onResize);
			ro.observe(el);
			return () => {
				ro?.unobserve(el);
				if (nodeEls.get(id) === el) {
					nodeEls.delete(id);
					lastNodePos.delete(id);
				}
			};
		};
	}

	function registerZone(tag: string) {
		return (el: HTMLElement) => {
			zoneEls.set(tag, el);
			lastZoneGeom.delete(tag);
			drawZone(tag);
			return () => {
				if (zoneEls.get(tag) === el) {
					zoneEls.delete(tag);
					lastZoneGeom.delete(tag);
				}
			};
		};
	}

	/** Mark an image as loaded, so its placeholder shape goes away. The frame learns the image's
	 *  aspect ratio, which a cropped card needs for its own shape. */
	function imgReady(el: HTMLImageElement) {
		const done = () => {
			el.dataset.loaded = '1';
			if (el.naturalWidth && el.naturalHeight) {
				const ar = el.naturalWidth / el.naturalHeight;
				el.parentElement?.style.setProperty('--ar', String(ar));
				const id = el.closest<HTMLElement>('.node')?.dataset.item;
				if (id) rememberAspect(id, ar);
			}
		};
		if (el.complete && el.naturalWidth) done();
		el.addEventListener('load', done);
		return () => el.removeEventListener('load', done);
	}

	// Data or filters changed: rebuild the node list; positions live outside Svelte state.
	$effect(() => {
		const list = items;
		const sc = scope;
		void zoneOf; // new groups re-zone the cards
		untrack(() => rebuild(list, sc));
	});

	// A new card size changes every box before the observer reports it; nudge the layout.
	$effect(() => {
		const s = size;
		untrack(() => {
			for (const n of nodes) {
				const ratio = n.w ? n.h / n.w : 1;
				const baseRatio = n.w && n.baseH != null ? n.baseH / n.w : null;
				n.w = s;
				n.h = Math.round(s * ratio);
				if (baseRatio != null) n.baseH = Math.round(s * baseRatio);
			}
			zoneOrigins.clear(); // places of the old card size would overlap
			refreshAnchors();
			reheat(0.35);
		});
	});

	$effect(() => {
		notesOn;
		untrack(() => reheat(0.25));
	});

	// ---------------------------------------------------------- Pan and zoom

	function stageRect(fresh = false) {
		if (!fresh && cachedStageRect) return cachedStageRect;
		cachedStageRect = stage?.getBoundingClientRect() ?? new DOMRect(0, 0, 1, 1);
		return cachedStageRect;
	}

	/** Fit every card into the visible part of the canvas. `explicit` stops later automatic fits. */
	export function fit(explicit = true) {
		userZoomed = false;
		if (explicit) {
			autoFit = false;
			fitPending = false;
		}
		const el = stage;
		if (!el) return;
		const W = Math.max(200, el.clientWidth - rightInset);
		const H = Math.max(200, el.clientHeight - DOCK_SPACE);
		if (!nodes.length) {
			view = { x: W / 2, y: H / 2, k: 1 };
			return;
		}
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		for (const n of nodes) {
			const pad = n.zone === null ? 0 : ZONE_PAD;
			const top = n.zone === null ? 0 : 44;
			minX = Math.min(minX, (n.x ?? 0) - n.w / 2 - pad);
			maxX = Math.max(maxX, (n.x ?? 0) + n.w / 2 + pad);
			minY = Math.min(minY, (n.y ?? 0) - n.h / 2 - top);
			maxY = Math.max(maxY, (n.y ?? 0) + n.h / 2 + pad);
		}
		if (!Number.isFinite(minX)) return;
		// The automatic fit keeps cards (and notes) readable; a board larger than the screen then
		// starts at its top-left. The fit button (explicit) still shows everything.
		view = fitView({ minX, minY, maxX, maxY }, W, H, {
			minK: explicit ? K_MIN : notesOn ? AUTO_FIT_NOTES : AUTO_FIT_MIN,
			maxK: 1.25,
			margin: W < 500 ? 16 : 48,
			top: 8
		});
	}

	function zoomAt(clientX: number, clientY: number, factor: number) {
		autoFit = false;
		const rect = stageRect();
		const px = clientX - rect.left;
		const py = clientY - rect.top;
		const k = clamp(view.k * factor, K_MIN, K_MAX);
		if (factor > 1) userZoomed = true;
		else if (k <= 1.05) userZoomed = false;
		const wx = (px - view.x) / view.k;
		const wy = (py - view.y) / view.k;
		view = { k, x: px - wx * k, y: py - wy * k };
	}

	/** Pan so the card is visible, when it is not. */
	export function reveal(itemId: string) {
		const n = byId.get(`i:${itemId}`);
		const el = stage;
		if (!n || !el) return;
		const W = el.clientWidth - rightInset;
		const H = Math.max(80, el.clientHeight - Math.max(DOCK_SPACE, bottomInset));
		const sx = view.x + (n.x ?? 0) * view.k;
		const sy = view.y + (n.y ?? 0) * view.k;
		const hw = (n.w * view.k) / 2;
		const hh = (n.h * view.k) / 2;
		if (sx - hw >= 0 && sx + hw <= W && sy - hh >= 0 && sy + hh <= H) return;
		autoFit = false;
		// A card taller than the free strip (a phone with the sheet open) shows its top.
		const y = hh * 2 > H ? 8 + hh - (n.y ?? 0) * view.k : H / 2 - (n.y ?? 0) * view.k;
		view = { ...view, x: W / 2 - (n.x ?? 0) * view.k, y };
	}

	const pointers = new Map<number, { x: number; y: number }>();
	let panFrom: { x: number; y: number } | null = null;
	let panPointer: number | null = null;
	let panMoved = false;
	let pinch: { dist: number; k: number; wx: number; wy: number } | null = null;
	/** Last pointer position over the canvas (client px), for paste. */
	let lastClient: { x: number; y: number } | null = null;

	function startPinch() {
		const [a, b] = [...pointers.values()];
		const rect = stageRect();
		const mx = (a.x + b.x) / 2 - rect.left;
		const my = (a.y + b.y) / 2 - rect.top;
		pinch = {
			dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
			k: view.k,
			wx: (mx - view.x) / view.k,
			wy: (my - view.y) / view.k
		};
		panPointer = null;
		panFrom = null;
		autoFit = false;
		cancelDrag();
	}

	function onStageDown(e: PointerEvent) {
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		if ((e.target as HTMLElement).closest('.node, .zhead')) return;
		stageRect(true);
		autoFit = false;
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pointers.size === 1) {
			panPointer = e.pointerId;
			panFrom = { x: e.clientX, y: e.clientY };
			panMoved = false;
		} else if (pointers.size === 2) {
			startPinch();
		}
	}

	function onStageMove(e: PointerEvent) {
		lastClient = { x: e.clientX, y: e.clientY };
		if (!pointers.has(e.pointerId)) return;
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pointers.size >= 2 && pinch) {
			const [a, b] = [...pointers.values()];
			const rect = stageRect();
			const mx = (a.x + b.x) / 2 - rect.left;
			const my = (a.y + b.y) / 2 - rect.top;
			const k = clamp((pinch.k * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist, K_MIN, K_MAX);
			if (k > pinch.k * 1.05) userZoomed = true;
			view = { k, x: mx - pinch.wx * k, y: my - pinch.wy * k };
			return;
		}
		if (!panFrom) return;
		const dx = e.clientX - panFrom.x;
		const dy = e.clientY - panFrom.y;
		if (!panMoved && Math.abs(dx) + Math.abs(dy) < 3) return;
		panMoved = true;
		panning = true;
		view = { ...view, x: view.x + dx, y: view.y + dy };
		panFrom = { x: e.clientX, y: e.clientY };
	}

	function onStageUp(e: PointerEvent) {
		const el = e.currentTarget as HTMLElement;
		if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
		const known = pointers.delete(e.pointerId);
		if (pointers.size < 2) pinch = null;
		panFrom = pointers.size === 1 ? { ...[...pointers.values()][0] } : null;
		if (pointers.size === 0) {
			const clicked = known && panPointer === e.pointerId && !panMoved && e.type === 'pointerup';
			panPointer = null;
			panning = false;
			if (clicked) onbackground();
		}
	}

	function onWheel(e: WheelEvent) {
		e.preventDefault();
		// Trackpad pinch arrives as ctrl+wheel with small deltas; scale those up.
		const d = e.ctrlKey ? e.deltaY * 6 : e.deltaY;
		zoomAt(e.clientX, e.clientY, Math.exp(-d * 0.0015));
	}

	function attachWheel(el: HTMLElement) {
		el.addEventListener('wheel', onWheel, { passive: false });
		return () => el.removeEventListener('wheel', onWheel);
	}

	// ----------------------------------------------------------------- Spots

	export function zoneAt(x: number, y: number): string | null {
		let best: string | null = null;
		let area = Infinity;
		for (const [tag, b] of zoneBoxes) {
			if (x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) continue;
			if (b.w * b.h < area) {
				area = b.w * b.h;
				best = tag;
			}
		}
		return best;
	}

	export function spotAtClient(clientX: number, clientY: number): Spot {
		const r = stageRect();
		const x = (clientX - r.left - view.x) / view.k;
		const y = (clientY - r.top - view.y) / view.k;
		return { x, y, zone: zoneAt(x, y) };
	}

	/** Centre of the visible canvas (left of the panel, above the dock). */
	export function centreSpot(): Spot {
		const r = stageRect();
		return spotAtClient(r.left + (r.width - rightInset) / 2, r.top + (r.height - DOCK_SPACE) / 2);
	}

	/** Where the pointer last was over the canvas, else the centre. */
	export function pointerSpot(): Spot {
		const r = stageRect();
		const p = lastClient;
		if (p && p.x >= r.left && p.x <= r.right - rightInset && p.y >= r.top && p.y <= r.bottom) {
			return spotAtClient(p.x, p.y);
		}
		return centreSpot();
	}

	// ------------------------------------------------------------- Dragging

	let drag: {
		n: CardNode;
		id: number;
		startX: number;
		startY: number;
		lastX: number;
		lastY: number;
		moved: boolean;
		from: Placement;
	} | null = null;

	function cardDown(e: PointerEvent, n: CardNode) {
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		e.stopPropagation();
		stageRect(true);
		// Warm the viewer copy now: 150-250 ms before the click opens the panel or the viewer.
		if (!uploading.has(n.item.id)) warmer.warm(urlOf(n.item));
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		if (e.pointerType === 'touch') {
			// A second finger turns any drag into a pinch, wherever the fingers land.
			pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (pointers.size >= 2) {
				startPinch();
				return;
			}
		}
		drag = { n, id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false, from: { x: n.x, y: n.y, fx: n.fx, fy: n.fy } };
	}

	/** End a drag without a drop target: a moved card stays pinned where it is. */
	function cancelDrag() {
		const zd = zdrag;
		if (zd) {
			zdrag = null;
			if (zd.moved) endZoneDrag(zd.tag);
		}
		const d = drag;
		if (!d) return;
		drag = null;
		dragId = null;
		dropZone = null;
		nodeEls.get(d.n.id)?.classList.remove('dragging');
		if (d.moved) pin(d.n);
	}

	function pin(n: CardNode) {
		const x = Math.round(n.x ?? 0);
		const y = Math.round(n.y ?? 0);
		n.x = n.fx = x;
		n.y = n.fy = y;
		mem.set(n.id, { x, y, fx: x, fy: y });
		queueSave(n.id, x, y);
	}

	function cardMove(e: PointerEvent) {
		lastClient = { x: e.clientX, y: e.clientY };
		if (pinch && pointers.has(e.pointerId)) {
			onStageMove(e);
			return;
		}
		const d = drag;
		if (!d || e.pointerId !== d.id) return;
		if (!d.moved) {
			if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5) return;
			d.moved = true;
			autoFit = false;
			dragId = d.n.id;
			nodeEls.get(d.n.id)?.classList.add('dragging');
		}
		d.n.x = (d.n.x ?? 0) + (e.clientX - d.lastX) / view.k;
		d.n.y = (d.n.y ?? 0) + (e.clientY - d.lastY) / view.k;
		d.n.fx = d.n.x;
		d.n.fy = d.n.y;
		d.lastX = e.clientX;
		d.lastY = e.clientY;
		const el = nodeEls.get(d.n.id);
		if (el) placeNode(d.n, el);
		if (d.n.zone !== null) drawZone(d.n.zone);
		const spot = spotAtClient(e.clientX, e.clientY);
		const target = spot.zone !== null && spot.zone !== d.n.zone ? spot.zone : null;
		if (target !== dropZone) dropZone = target;
	}

	function cardUp(e: PointerEvent, n: CardNode) {
		const el = e.currentTarget as HTMLElement;
		if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
		if (pointers.delete(e.pointerId)) {
			if (pointers.size < 2) pinch = null;
			panFrom = null;
			panPointer = null;
		}
		const d = drag;
		if (!d || e.pointerId !== d.id) return;
		drag = null;
		el.classList.remove('dragging');
		if (!d.moved) {
			if (e.type === 'pointerup') onselect(n.item.id);
			return;
		}
		dragId = null;
		pin(n);
		const target = dropZone;
		dropZone = null;
		if (target) onrezone?.(n.item, target, d.from);
		refreshAnchors();
		drawZones();
		reheat(0.25);
	}

	// Dragging a zone by its label moves all its cards together and pins them where they land.
	let zdrag: { tag: string; id: number; startX: number; startY: number; lastX: number; lastY: number; moved: boolean } | null = null;

	function zoneDown(e: PointerEvent, tag: string) {
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		e.stopPropagation();
		(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
		if (e.pointerType === 'touch') {
			pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (pointers.size >= 2) {
				startPinch();
				return;
			}
		}
		zdrag = { tag, id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, moved: false };
	}

	function zoneMove(e: PointerEvent) {
		lastClient = { x: e.clientX, y: e.clientY };
		if (pinch && pointers.has(e.pointerId)) {
			onStageMove(e);
			return;
		}
		const d = zdrag;
		if (!d || e.pointerId !== d.id) return;
		if (!d.moved) {
			if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 5) return;
			d.moved = true;
			autoFit = false;
			zoneEls.get(d.tag)?.classList.add('moving');
		}
		const dx = (e.clientX - d.lastX) / view.k;
		const dy = (e.clientY - d.lastY) / view.k;
		d.lastX = e.clientX;
		d.lastY = e.clientY;
		for (const n of members.get(d.tag) ?? []) {
			n.x = (n.x ?? 0) + dx;
			n.y = (n.y ?? 0) + dy;
			n.fx = n.x;
			n.fy = n.y;
			const el = nodeEls.get(n.id);
			if (el) placeNode(n, el);
		}
		drawZones();
		// Free cards of other zones step aside from the pinned ones while it moves.
		reheat(0.2);
	}

	function zoneUp(e: PointerEvent) {
		const el = e.currentTarget as HTMLElement;
		if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
		if (pointers.delete(e.pointerId)) {
			if (pointers.size < 2) pinch = null;
			panFrom = null;
			panPointer = null;
		}
		const d = zdrag;
		if (!d || e.pointerId !== d.id) return;
		zdrag = null;
		if (d.moved) endZoneDrag(d.tag);
	}

	/** Drop: keep the zone clear of the others, then pin every card of it and save the spots. */
	function endZoneDrag(tag: string) {
		zoneEls.get(tag)?.classList.remove('moving');
		const list = members.get(tag) ?? [];
		const box = zoneBox(list);
		if (box) {
			const others = [...zoneBoxes].filter(([t]) => t !== tag).map(([, b]) => b);
			const { dx, dy } = separateFrom(box, others);
			for (const n of list) {
				n.x = (n.x ?? 0) + dx;
				n.y = (n.y ?? 0) + dy;
			}
		}
		for (const n of list) pin(n);
		refreshAnchors();
		drawZones();
		reheat(0.25);
	}

	function cardKey(e: KeyboardEvent, n: CardNode) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			onselect(n.item.id);
		}
	}

	// ------------------------------------------------- Menus, drop, dblclick

	function onContext(e: MouseEvent) {
		if (!oncontext) return;
		e.preventDefault();
		const card = (e.target as HTMLElement).closest<HTMLElement>('.node');
		if (card?.dataset.item) {
			oncontext({ kind: 'card', id: card.dataset.item, clientX: e.clientX, clientY: e.clientY });
		} else {
			oncontext({ kind: 'canvas', clientX: e.clientX, clientY: e.clientY, spot: spotAtClient(e.clientX, e.clientY) });
		}
	}

	function onDblClick(e: MouseEvent) {
		if (!onpick || (e.target as HTMLElement).closest('.node, .zhead')) return;
		onpick(spotAtClient(e.clientX, e.clientY));
	}

	const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');

	// Without onfiles a dropped file is still caught, so the browser does not leave the board to open it.
	function onDragOver(e: DragEvent) {
		if (!hasFiles(e)) return;
		e.preventDefault();
		if (!onfiles) return;
		if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
		fileOver = true;
		lastClient = { x: e.clientX, y: e.clientY };
		const z = spotAtClient(e.clientX, e.clientY).zone;
		if (z !== dropZone) dropZone = z;
	}

	function onDragLeave(e: DragEvent) {
		const to = e.relatedTarget as Node | null;
		if (to && stage?.contains(to)) return;
		fileOver = false;
		dropZone = null;
	}

	function onDrop(e: DragEvent) {
		if (!hasFiles(e)) return;
		e.preventDefault();
		if (!onfiles) return;
		fileOver = false;
		dropZone = null;
		const files = [...(e.dataTransfer?.files ?? [])];
		const images = files.filter((f) => f.type.startsWith('image/'));
		if (!images.length) {
			ontoast?.(t('board.onlyImages'));
			return;
		}
		onfiles(images, spotAtClient(e.clientX, e.clientY));
	}

	// ------------------------------------------------------- Saved positions

	/** Pending positions per map scope: '<scope>|<node key>'. */
	const pendingSaves = new Map<string, { scope: string; key: string; x: number; y: number }>();
	let saveTimer: ReturnType<typeof setTimeout> | undefined;

	function queueSave(key: string, x: number, y: number) {
		if (!store || !seededScope) return;
		pendingSaves.set(`${seededScope}|${key}`, { scope: seededScope, key, x, y });
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => void flushSaves(), 600);
	}

	/** All position writes (upserts and deletes) run one after another, so a delete can never be
	 *  overtaken by an older upsert that brings the pin back. */
	let writes: Promise<void> = Promise.resolve();
	function serial(job: () => PromiseLike<unknown>, failText: string): Promise<void> {
		writes = writes.then(job).then(
			() => {},
			() => ontoast?.(failText)
		);
		return writes;
	}

	/** Write the pending positions now, one call per map scope. Errors show a toast, never throw. */
	function flushSaves(): Promise<void> {
		clearTimeout(saveTimer);
		saveTimer = undefined;
		// Rows queued while saving was on are written even if it is off now (concept mode came on).
		const db = pb;
		if (!db || pendingSaves.size === 0) return writes;
		const rows = [...pendingSaves.values()];
		pendingSaves.clear();
		const byScope = new Map<string, { key: string; x: number; y: number }[]>();
		for (const r of rows) {
			const list = byScope.get(r.scope) ?? [];
			list.push({ key: r.key, x: r.x, y: r.y });
			byScope.set(r.scope, list);
		}
		return serial(
			async () => {
				// Wait for every scope before the chain moves on, so a later delete never races a write.
				const res = await Promise.allSettled([...byScope].map(([sc, list]) => savePositions(db, sc, list)));
				const bad = res.find((r) => r.status === 'rejected');
				if (bad) throw bad.reason;
			},
			t('board.positionsNotSaved')
		);
	}

	/** Pin a new card where it was added and remember that spot for this map. */
	export function place(itemId: string, x: number, y: number) {
		const key = `i:${itemId}`;
		const rx = Math.round(x);
		const ry = Math.round(y);
		mem.set(key, { x: rx, y: ry, fx: rx, fy: ry });
		queueSave(key, rx, ry);
	}

	/** Put a card back where it was (undo of a zone change). A free card is released again. */
	export function restore(itemId: string, from: Placement) {
		const key = `i:${itemId}`;
		const n = byId.get(key);
		const pinned = from.fx != null && from.fy != null;
		const p = { x: from.x, y: from.y, fx: pinned ? from.fx : null, fy: pinned ? from.fy : null };
		mem.set(key, p);
		if (n) Object.assign(n, p);
		if (pinned) queueSave(key, from.fx as number, from.fy as number);
		else if (store && seededScope) {
			pendingSaves.delete(`${seededScope}|${key}`);
			const sc = seededScope;
			const db = store;
			void serial(() => deletePosition(db, sc, key), t('board.positionNotSaved'));
		}
		reheat(0.3);
	}

	/** Drop what is known about a deleted card. */
	export function forget(itemId: string) {
		const key = `i:${itemId}`;
		mem.delete(key);
		for (const k of pendingSaves.keys()) if (k.endsWith(`|${key}`)) pendingSaves.delete(k);
		const db = store;
		if (db) void serial(() => deletePosition(db, null, key), t('board.positionNotRemoved'));
	}

	/** Lay the cards in view out again. Cards placed by hand lose their spot; the answer is a function
	 *  that puts every card back (undefined when no card was placed by hand, so nothing is lost). */
	export async function autoLayout(): Promise<(() => void) | undefined> {
		const keys = nodes.map((n) => n.id);
		const before = nodes.map((n) => ({ id: n.id, x: n.x, y: n.y, fx: n.fx, fy: n.fy }));
		const scopeBefore = seededScope;
		const placesBefore = new Map(zoneOrigins);
		const undo = before.some((b) => b.fx != null && b.fy != null) ? () => undoLayout(before, scopeBefore, placesBefore) : undefined;
		for (const n of nodes) {
			n.fx = null;
			n.fy = null;
			mem.set(n.id, { x: n.x, y: n.y, fx: null, fy: null });
		}
		for (const k of pendingSaves.keys()) if (keys.some((key) => k.endsWith(`|${key}`))) pendingSaves.delete(k);
		zoneOrigins.clear();
		refreshAnchors();
		autoFit = true;
		fitPending = true;
		reheat(0.9);
		if (!store || !seededScope) return undo;
		const sc = seededScope;
		const db = store;
		await serial(() => deletePosition(db, sc, keys), t('board.layoutNotSaved'));
		// Another map opened while the layout was being stored: an Undo there would do nothing.
		return seededScope === sc ? undo : undefined;
	}

	/** Undo of autoLayout: every card back where it was, hand-placed cards pinned (and saved) again. */
	function undoLayout(
		before: { id: string; x?: number; y?: number; fx?: number | null; fy?: number | null }[],
		sc: string | null,
		places: Map<string, { x: number; y: number }>
	) {
		if (sc !== seededScope) return; // another map is open now
		zoneOrigins.clear();
		for (const [k, p] of places) zoneOrigins.set(k, p);
		for (const b of before) {
			const n = byId.get(b.id);
			// Leave a card placed by hand after the layout. A card not on the board now (hidden by a filter)
			// still gets its pin back; a position row for an image deleted since is harmless.
			if (n && (n.fx != null || n.fy != null)) continue;
			const pinned = b.fx != null && b.fy != null;
			const p = { x: b.x, y: b.y, fx: pinned ? b.fx : null, fy: pinned ? b.fy : null };
			mem.set(b.id, p);
			if (n) Object.assign(n, p);
			if (pinned) queueSave(b.id, b.fx as number, b.fy as number);
		}
		refreshAnchors();
		autoFit = false;
		fitPending = false;
		reheat(0.3);
	}

	// ------------------------------------------------------------- Lifecycle

	onMount(() => {
		const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
		reduced = mq.matches;
		const onMq = () => (reduced = mq.matches);
		mq.addEventListener('change', onMq);
		const onHide = () => void flushSaves();
		window.addEventListener('pagehide', onHide);
		return () => {
			mq.removeEventListener('change', onMq);
			window.removeEventListener('pagehide', onHide);
			void flushSaves();
			ro?.disconnect();
			warmer.stop();
			sim?.stop();
			sim = null;
		};
	});

	// ---------------------------------------------------------------- Helpers

	const pct = (v: number) => `${clamp(Number.isFinite(v) ? v : 0, 0, 1) * 100}%`;
	type Rect = { x: number; y: number; w: number; h: number };
	/** A region box, in card coordinates: with a crop, moved into the cropped part (the frame clips the rest). */
	const regionStyle = (r: Rect, c: Rect | null) => {
		if (!c) return `left:${pct(r.x)};top:${pct(r.y)};width:${pct(r.w)};height:${pct(r.h)}`;
		const p = (v: number) => `${(Number.isFinite(v) ? v : 0) * 100}%`;
		return `left:${p((r.x - c.x) / c.w)};top:${p((r.y - c.y) / c.h)};width:${p(r.w / c.w)};height:${p(r.h / c.h)}`;
	};
	/** A zone with no card a search finds fades with its cards. */
	const zoneHasMatch = (tag: string) => !!members.get(tag)?.some((n) => matches?.has(n.item.id));
	/** The highlight is a tag, or a zone key in concept mode (a group chip). */
	const zoneHasTag = (zone: string, tag: string) => zone === tag;
	const inHighlight = (i: Inspiration) => (zoneLabels ? zoneOf(i) === highlight : (i.tags ?? []).includes(highlight ?? ''));
	const faded = (i: Inspiration) => (matches !== null && !matches.has(i.id)) || (highlight !== null && !inHighlight(i));
	/** A card a search or a highlighted tag finds: it gets a ring, so the results lead, not the fading. */
	const hit = (i: Inspiration) => (matches !== null || highlight !== null) && !faded(i);
	const alt = (i: Inspiration) => (i.note ? i.note.slice(0, 80) : t('board.altNoNote'));
</script>

<div
	class="stage"
	class:panning
	bind:this={stage}
	style:--card="{size}px"
	style:background-size="{grid}px {grid}px"
	style:background-position="{view.x}px {view.y}px"
	role="application"
	aria-label={t('board.ariaBoard')}
	{@attach attachWheel}
	{@attach watchStage}
	onpointerdown={onStageDown}
	onpointermove={onStageMove}
	onpointerup={onStageUp}
	onpointercancel={onStageUp}
	onpointerleave={(e) => {
		if (!pointers.has(e.pointerId)) lastClient = null;
	}}
	oncontextmenu={onContext}
	ondblclick={onDblClick}
	ondragover={onDragOver}
	ondragleave={onDragLeave}
	ondrop={onDrop}
>
	<div class="world" class:pending={!ready} style:transform="translate({view.x}px, {view.y}px) scale({view.k})" style:--k={view.k}>
		{#each zones as z (z.tag)}
			{@const c = colors.get(z.tag)}
			<div
				class="zone"
				class:dim={(highlight !== null && !zoneHasTag(z.tag, highlight)) || (matches !== null && !zoneHasMatch(z.tag))}
				class:hl={highlight === z.tag}
				class:fresh={fresh.has(z.tag)}
				class:target={dropZone === z.tag}
				style:--zl={c?.light}
				style:--zd={c?.dark}
				data-zone={z.tag}
				{@attach registerZone(z.tag)}
			>
				<div
					class="zhead"
					role="presentation"
					onpointerdown={(e) => zoneDown(e, z.tag)}
					onpointermove={zoneMove}
					onpointerup={zoneUp}
					onpointercancel={zoneUp}
				>
					<span class="zlabel" class:provisional={provisional.has(z.tag)} title={zoneTitles?.get(z.tag) || undefined}
						>{zoneLabels ? zoneLabels.get(z.tag) || '…' : z.tag}<span class="zcount">&nbsp;·&nbsp;{z.count}</span></span
					>
				</div>
			</div>
		{/each}

		{#each nodes as n (n.id)}
			{@const item = n.item}
			<!-- 480px thumbnails, except a narrow crop: it enlarges a small part, which needs the full file. -->
			{@const url = item.crop && item.crop.w < 0.6 ? urlOf(item) : thumbUrl(urlOf(item))}
			{@const regions = item.regions ?? []}
			{@const marked = regions.map((r, ri) => ({ note: r.note, n: ri + 1 })).filter((r) => r.note?.trim())}
			<div
				class="node"
				class:sel={selectedId === item.id}
				class:fade={faded(item)}
				class:hit={hit(item)}
				class:weak={weak.has(item.id)}
				class:uploading={uploading.has(item.id)}
				aria-busy={uploading.has(item.id)}
				data-id={n.id}
				data-item={item.id}
				{@attach registerCard(n.id)}
				onpointerdown={(e) => cardDown(e, n)}
				onpointermove={cardMove}
				onpointerup={(e) => cardUp(e, n)}
				onpointercancel={(e) => cardUp(e, n)}
				onkeydown={(e) => cardKey(e, n)}
				role="button"
				tabindex="0"
				aria-label={alt(item)}
				aria-describedby={marked.length ? `cap-${n.id}` : undefined}
				aria-pressed={selectedId === item.id}
			>
				<div class="card">
					<div
						class="shot"
						class:cropped={!!item.crop}
						style:--ar={shapeOf(item.id, shapes)}
						style:--cx={item.crop?.x}
						style:--cy={item.crop?.y}
						style:--cw={item.crop?.w}
						style:--ch={item.crop?.h}
					>
						{#if url}
							{#key url}<img src={url} alt="" loading="lazy" decoding="async" draggable="false" onerror={(e) => thumbMissing(e.currentTarget as HTMLImageElement, urlOf(item))} {@attach imgReady} />
							<span class="missing gone">{t('common.noImage')}</span>{/key}
							{#if url !== urlOf(item) && wantsHi(n)}
								<img class="hi" src={urlOf(item)} alt="" loading="lazy" decoding="async" draggable="false" {@attach hiReady} />
							{/if}
						{:else}
							<span class="missing">{t('common.noImage')}</span>
						{/if}
						{#each regions as r, ri (ri)}
							<div
								class="region"
								class:boxed={showBoxes}
								class:hot={hot?.id === item.id && hot.r === ri}
								style={regionStyle(r, item.crop)}
							>
								<span class="rtag">
									<span class="rnum">{ri + 1}</span>
									{#if showRegionNotes && r.note}<span class="rnote">{r.note}</span>{/if}
								</span>
							</div>
						{/each}
						{#if item.suggestion}
							<span class="sugg" title={t('board.suggTitle')}>✦</span>
						{/if}
						{#if onexpand && url}
								<button
									type="button"
									class="expand"
									aria-label={t('board.expand')}
									title={t('board.expand')}
									onpointerdown={(e) => e.stopPropagation()}
									onkeydown={(e) => e.stopPropagation()}
									onclick={(e) => {
										e.stopPropagation();
										onexpand(item.id);
									}}
								>
									<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></svg>
								</button>
							{/if}
							{#if regions.length && !showBoxes}
							<span class="rcount" title={t('board.regionsTitle', { n: regions.length })}>
								{regions.length}
							</span>
						{/if}
					</div>
					{#if item.note || marked.length}
						<!-- Notes under the card when Σημειώσεις is on; otherwise a hover caption. -->
						<div class="cap" class:float={!notesOn} id={`cap-${n.id}`}>
							{#if item.note}<p class="cardnote">{item.note}</p>{/if}
							{#if marked.length}
								<ol class="rlist">
									{#each marked as r (r.n)}
										<li
											onpointerenter={() => (hot = { id: item.id, r: r.n - 1 })}
											onpointerleave={() => (hot = null)}
										>
											<span class="rn">{r.n}</span><span class="rt">{r.note}</span>
										</li>
									{/each}
								</ol>
							{/if}
						</div>
					{/if}
				</div>
			</div>
		{/each}
	</div>

	{#if fileOver}
		<div class="dropveil" aria-hidden="true">
			<p>
				{t('board.dropToAdd')}{#if dropZone}<span> {t('board.dropIn')} <b>#{dropZone}</b></span>{/if}
			</p>
		</div>
	{/if}
</div>

<style>
	.stage {
		position: absolute;
		inset: 0;
		overflow: hidden;
		touch-action: none;
		cursor: grab;
		background-color: var(--canvas);
		background-image: radial-gradient(circle at 1px 1px, var(--line-strong) 1px, transparent 1.2px);
		user-select: none;
		-webkit-user-select: none;
	}
	.stage.panning {
		cursor: grabbing;
	}

	.world {
		position: absolute;
		left: 0;
		top: 0;
		width: 0;
		height: 0;
		transform-origin: 0 0;
		will-change: transform;
		transition: opacity 0.2s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	/* Laid out but not shown yet: the board appears once, in place. */
	.world.pending {
		opacity: 0;
	}

	/* ------------------------------------------------------------ zones */
	.zone {
		--z: light-dark(var(--zl, #7d7a72), var(--zd, #9a978f));
		position: absolute;
		left: 0;
		top: 0;
		border-radius: 20px;
		background: color-mix(in srgb, var(--z) 12%, transparent);
		border: 1px solid color-mix(in srgb, var(--z) 40%, transparent);
		pointer-events: none;
		transition:
			opacity 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
			background-color 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
			border-color 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.zone.dim {
		opacity: 0.5;
	}
	.zone.hl {
		background: color-mix(in srgb, var(--z) 16%, transparent);
		border-color: color-mix(in srgb, var(--z) 55%, transparent);
	}
	.zone.target {
		background: color-mix(in srgb, var(--z) 14%, transparent);
		border: 1.5px dashed color-mix(in srgb, var(--z) 75%, transparent);
	}
	.zhead {
		position: absolute;
		left: 0;
		top: 0;
		display: flex;
		align-items: center;
		gap: 0.3em;
		/* Labels stay about 12px on screen, up to the room the zone's top padding leaves. */
		font-size: min(20px, calc(12px / var(--k, 1)));
		padding: 0.6em 0 0 1.2em;
		pointer-events: auto;
		cursor: grab;
	}
	.zhead:active {
		cursor: grabbing;
	}
	.zone:global(.moving) {
		border-color: color-mix(in srgb, var(--z) 75%, transparent);
	}
	.zlabel {
		font-weight: 600;
		letter-spacing: 0.01em;
		white-space: nowrap;
		color: color-mix(in srgb, var(--z) 82%, var(--text));
		line-height: 1.2;
	}
	.zcount {
		font-weight: 500;
		font-variant-numeric: tabular-nums;
		opacity: 0.75;
	}
	/* A stand-in label (the most common tag) until the group has its name. */
	.zlabel.provisional {
		font-style: italic;
		font-weight: 500;
		opacity: 0.6;
	}
	/* A zone whose name just arrived: a short glow on the rect and a pop on the label. */
	.zone.fresh {
		animation: zfresh 1.6s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.zone.fresh .zlabel {
		display: inline-block;
		transform-origin: left center;
		animation: zpop 0.7s cubic-bezier(0.3, 1.6, 0.5, 1);
	}
	@keyframes zfresh {
		0%,
		35% {
			background: color-mix(in srgb, var(--z) 22%, transparent);
			border-color: var(--z);
			box-shadow: 0 0 0 4px color-mix(in srgb, var(--z) 25%, transparent);
		}
	}
	@keyframes zpop {
		0% {
			transform: scale(0.85);
			opacity: 0;
		}
		60% {
			transform: scale(1.08);
			opacity: 1;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.zone.fresh,
		.zone.fresh .zlabel {
			animation: none;
		}
		.zone.fresh {
			border-color: var(--z);
		}
	}
	/* Fits its group only loosely: faint, and last in the group. */
	.node.weak {
		opacity: 0.55;
	}
	.node.weak .card {
		outline: 1.5px dashed color-mix(in srgb, var(--text) 30%, transparent);
		outline-offset: 2px;
	}

	/* ------------------------------------------------------------ cards */
	.node {
		position: absolute;
		left: 0;
		top: 0;
		width: var(--card, 160px);
		cursor: grab;
		transition: opacity 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
		outline: none;
	}
	/* The other cards step back but stay readable as context (at 0.15 the board looked broken). */
	.node.fade {
		opacity: 0.4;
	}
	.node.fade .shot img {
		filter: grayscale(1);
	}
	/* Still uploading: the local preview shows at once, dimmed, with a thin moving bar. */
	.node.uploading .shot img {
		opacity: 0.55;
	}
	.node.uploading .shot::after {
		content: '';
		position: absolute;
		left: 0;
		bottom: 0;
		height: 3px;
		width: 35%;
		background: var(--accent, currentColor);
		animation: upload-bar 1.1s ease-in-out infinite;
	}
	@keyframes upload-bar {
		from { transform: translateX(-100%); }
		to { transform: translateX(290%); }
	}
	@media (prefers-reduced-motion: reduce) {
		.node.uploading .shot::after { animation: none; width: 100%; opacity: 0.5; }
	}
	.node:global(.dragging) {
		z-index: 5;
		cursor: grabbing;
	}
	.node.sel {
		z-index: 3;
	}
	.card {
		background: var(--raised);
		padding: 6px;
		border-radius: 6px;
		contain: layout style;
		box-shadow:
			0 1px 2px rgb(0 0 0 / 0.06),
			0 8px 24px -12px rgb(0 0 0 / 0.25);
		transition:
			transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
			box-shadow 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@media (hover: hover) {
		.node:hover .card {
			transform: translateY(-2px);
			box-shadow:
				0 2px 4px rgb(0 0 0 / 0.07),
				0 14px 30px -14px rgb(0 0 0 / 0.32);
		}
	}
	.node:global(.dragging) .card {
		transform: translateY(-3px) rotate(-0.6deg);
		box-shadow:
			0 2px 4px rgb(0 0 0 / 0.08),
			0 22px 40px -16px rgb(0 0 0 / 0.4);
	}
	.node.hit .card {
		box-shadow:
			0 0 0 2px color-mix(in srgb, var(--accent) 65%, transparent),
			0 8px 24px -12px rgb(0 0 0 / 0.3);
	}
	.node.sel .card {
		box-shadow:
			0 0 0 2px var(--accent),
			0 8px 24px -12px rgb(0 0 0 / 0.3);
	}
	.node:focus-visible .card {
		box-shadow:
			0 0 0 2px var(--bg),
			0 0 0 4px var(--accent);
	}
	.shot {
		position: relative;
		line-height: 0;
		border-radius: var(--r-img);
		overflow: hidden;
		background: var(--sunk);
	}
	.shot img {
		display: block;
		width: 100%;
		height: auto;
		pointer-events: none;
	}
	/* Full file over the thumbnail: same box, invisible until loaded, then a soft fade. */
	.shot img.hi {
		position: absolute;
		inset: auto;
		left: 0;
		top: 0;
		height: 100%;
		transition: opacity 0.35s ease;
	}
	.shot img.hi:not([data-loaded]) {
		opacity: 0;
	}
	.shot.cropped img.hi {
		left: calc(-100% * var(--cx) / var(--cw));
		top: calc(-100% * var(--cy) / var(--ch));
		height: calc(100% / var(--ch));
	}
	@media (prefers-reduced-motion: reduce) {
		.shot img.hi {
			transition: none;
		}
	}
	/* Until the picture loads, its frame takes the shape seen on an earlier visit (else 4:3). */
	.shot img:not([data-loaded]) {
		aspect-ratio: var(--ar, 4 / 3);
	}
	/* Cropped card: the frame takes the crop's shape and the whole image moves inside it. */
	.shot.cropped {
		aspect-ratio: calc(var(--ar, 1.333) * var(--cw) / var(--ch));
	}
	.shot.cropped img {
		position: absolute;
		max-width: none;
		width: calc(100% / var(--cw));
		height: calc(100% / var(--ch));
		left: calc(-100% * var(--cx) / var(--cw));
		top: calc(-100% * var(--cy) / var(--ch));
		aspect-ratio: auto;
	}
	/* Shown only after the card's image failed for good (see thumbMissing). */
	.missing.gone,
	img:global([data-broken]) {
		display: none;
	}
	img:global([data-broken]) ~ :global(.hi) {
		display: none;
	}
	img:global([data-broken]) ~ .missing.gone {
		display: block;
	}
	.missing {
		display: block;
		padding: 28px 8px;
		text-align: center;
		color: var(--muted);
		font-size: 11px;
		line-height: 1.3;
	}
	/* Region marks stay the same size on screen at any zoom (--k is the zoom).
	   Small cards show only a count; hovering a card shows its boxes. */
	.region {
		position: absolute;
		border: calc(1.5px / var(--k, 1)) solid var(--accent);
		border-radius: calc(3px / var(--k, 1));
		box-shadow: 0 0 0 calc(1px / var(--k, 1)) rgb(255 255 255 / 0.35);
		pointer-events: none;
		opacity: 0;
		transition:
			opacity 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
			background-color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.region.boxed,
	.node:hover .region,
	.node:focus-visible .region {
		opacity: 1;
	}
	.region.hot {
		opacity: 1;
		background: color-mix(in srgb, var(--accent) 22%, transparent);
		border-width: calc(2.5px / var(--k, 1));
	}
	.node:hover .rcount,
	.node:focus-visible .rcount {
		opacity: 0;
	}
	.rtag {
		position: absolute;
		top: 0;
		left: 0;
		display: flex;
		align-items: flex-start;
		max-width: 100%;
		font-size: calc(10.5px / var(--k, 1));
		line-height: 1.25;
	}
	.rnum {
		flex: none;
		background: var(--accent);
		color: var(--on-accent);
		font-weight: 700;
		line-height: 1;
		padding: 0.3em 0.5em;
		border-radius: 0 0 0.35em 0;
	}
	.rnote {
		min-width: 0;
		max-width: 22em;
		background: rgb(20 18 16 / 0.78);
		color: #fff;
		padding: 0.25em 0.55em;
		border-radius: 0 0 0.35em 0;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.sugg {
		position: absolute;
		top: 6px;
		left: 6px;
		width: 18px;
		height: 18px;
		display: grid;
		place-items: center;
		background: var(--raised);
		color: var(--accent);
		font-size: 11px;
		line-height: 1;
		border-radius: 999px;
		box-shadow: 0 0 0 1px var(--line);
	}
	/* Full-screen button: top-right of the picture, on hover or focus; always there on touch screens.
	   It keeps a steady size on screen at any zoom (--k is the zoom). */
	.expand {
		position: absolute;
		top: 6px;
		right: 6px;
		z-index: 3;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		padding: 0;
		border-radius: var(--r-ctl);
		border: 1px solid var(--line);
		background: color-mix(in srgb, var(--raised) 92%, transparent);
		color: var(--text);
		cursor: pointer;
		opacity: 0;
		transform: scale(clamp(0.8, calc(1 / var(--k, 1)), 2.2));
		transform-origin: top right;
		transition: opacity 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.node:hover .expand,
	.node:focus-within .expand,
	.node.sel .expand,
	.expand:focus-visible {
		opacity: 0.95;
	}
	.expand:hover {
		opacity: 1;
	}
	/* Touch screens: a tap opens the card; its full-screen button shows on the selected card only,
	   so it never sits on every picture or over the region count. */
	@media (hover: none) {
		.expand {
			pointer-events: none;
		}
		.node.sel .expand {
			opacity: 0.9;
			pointer-events: auto;
		}
	}
	.node.sel .rcount {
		opacity: 0;
	}
	.expand svg {
		width: 14px;
		height: 14px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.rcount {
		position: absolute;
		top: 6px;
		right: 6px;
		min-width: 18px;
		height: 18px;
		display: grid;
		place-items: center;
		background: var(--accent);
		color: var(--on-accent);
		font-size: 10.5px;
		font-weight: 700;
		line-height: 1;
		padding: 0 5px;
		border-radius: 999px;
		box-shadow: 0 0 0 2px var(--raised);
	}
	.cap {
		display: grid;
		gap: 5px;
		margin: 7px 2px 1px;
		font-size: 12.5px;
		line-height: 1.4;
		color: var(--text);
	}
	/* Σημειώσεις off: the same notes appear as a caption under the card on hover. */
	.cap.float {
		position: absolute;
		left: 0;
		right: 0;
		top: calc(100% - 4px);
		margin: 0;
		padding: 8px 8px 9px;
		background: var(--raised);
		border-radius: 0 0 6px 6px;
		box-shadow: 0 14px 28px -14px rgb(0 0 0 / 0.35);
		opacity: 0;
		visibility: hidden;
		transition:
			opacity 0.15s cubic-bezier(0.2, 0.8, 0.2, 1) 0s,
			visibility 0s linear 0.15s;
	}
	@media (hover: hover) {
		.node:hover .cap.float {
			opacity: 1;
			visibility: visible;
			transition-delay: 0.25s, 0.25s;
		}
		.node:hover {
			z-index: 4;
		}
	}
	.node:focus-visible {
		z-index: 4;
	}
	.node:focus-visible .cap.float {
		opacity: 1;
		visibility: visible;
	}
	.node:global(.dragging) .cap.float {
		visibility: hidden;
	}
	.cardnote {
		margin: 0;
		display: -webkit-box;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.rlist {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 3px;
		color: var(--muted);
	}
	.rlist li {
		display: flex;
		align-items: baseline;
		gap: 6px;
		min-width: 0;
		border-radius: 4px;
	}
	.rn {
		flex: none;
		min-width: 1.45em;
		padding: 0.1em 0.3em;
		border-radius: 999px;
		background: color-mix(in srgb, var(--accent) 14%, transparent);
		color: var(--accent);
		font-size: 0.85em;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
		text-align: center;
		line-height: 1.35;
	}
	.rt {
		min-width: 0;
		display: -webkit-box;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.rlist li:hover .rt {
		color: var(--text);
	}

	/* ------------------------------------------------------------ drop veil */
	.dropveil {
		position: absolute;
		inset: 10px;
		border: 2px dashed color-mix(in srgb, var(--accent) 60%, transparent);
		border-radius: var(--r-panel);
		background: color-mix(in srgb, var(--accent) 5%, transparent);
		display: grid;
		place-items: center;
		pointer-events: none;
	}
	.dropveil p {
		margin: 0;
		padding: 10px 18px;
		border-radius: var(--r-pill);
		background: var(--raised);
		box-shadow:
			0 12px 32px -12px rgb(0 0 0 / 0.3),
			0 0 0 1px var(--line);
		font-size: 14px;
		color: var(--text);
	}

	@media (prefers-reduced-motion: reduce) {
		.zone,
		.node,
		.card,
		.region,
		.cap.float {
			transition: none;
		}
		.node:hover .card,
		.node:global(.dragging) .card {
			transform: none;
		}
	}
</style>
