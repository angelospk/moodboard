<script lang="ts">
	import { untrack } from 'svelte';
	import { t } from '#lib/i18n.js';
	// Full-screen view of one image, with a crop tool. The crop is only a rectangle stored on the row
	// (fractions of the image); the file stays whole. The viewer, like every other view, shows only the
	// crop; the crop tool alone shows the whole image.
	import type { Crop, Region } from '#lib/types.js';
	import { cropAspect, isGifUrl, placementStyle, validCrop } from '#lib/crop.js';
	import { svgPoints } from '#lib/shape.js';
	import { hiResUrl, renewedUrl, thumbUrl } from '#lib/inspirations.js';
	import { pb } from '#lib/pb.js';
	import { clampPan, DBLCLICK_ZOOM, loupeView, MAX_ZOOM, panBy, pinchView, pixelCap, RESET, wheelFactor, zoomAt, zoomTo, type View } from '#lib/zoom.js';
	import { Prefetcher } from '#lib/prefetch.js';
	interface Props {
		/** The stored file is a GIF (a fresh upload shows a blob: URL, so the page tells). */
		gif?: boolean;
		src: string | null;
		alt?: string;
		/** Page the image came from (shown as a link). */
		sourceUrl?: string | null;
		crop: Crop | null;
		/** What the user marked: shown over the image (boxes and freeform shapes) with their notes. */
		regions?: Region[];
		/** Save a new crop (null = whole image). Undefined (a public visitor) hides the crop tool. */
		oncrop?: (crop: Crop | null) => void;
		/** Leave the viewer and open the editor for this image. Undefined hides the button. */
		onedit?: () => void;
		onclose: () => void;
		/** Undefined disables this direction. */
		onprev?: () => void;
		onnext?: () => void;
		/** Tag chips over the image: the arrows step only through the chosen tag's images. */
		tags?: { tag: string; count: number; color?: string; label?: string }[];
		/** The chosen tag; null = every image. */
		tag?: string | null;
		/** Where the image is in the list the arrows step through. */
		position?: { n: number; of: number };
		/** Choose another tag (null = every image). Undefined hides the chips. */
		ontag?: (tag: string | null) => void;
		/** Urls of the images the arrows lead to, most likely first (see neighborUrls). They download
		 *  quietly once this image has loaded. */
		neighbors?: string[];
		/** The image's note: hidden by default (the picture comes first), one click shows it. */
		note?: string;
		/** Images of the same project that look alike (thumbnail urls), shown as a strip under the image. */
		similar?: { id: string; src: string }[];
		/** Show a similar image in the viewer. Undefined hides the strip. */
		onsimilar?: (id: string) => void;
	}
	let { src, gif = false, alt = '', sourceUrl = null, crop, regions = [], oncrop, onedit, onclose, onprev, onnext, tags = [], tag = null, position, ontag, neighbors = [], note = '', similar = [], onsimilar }: Props = $props();
	const showTags = $derived(!!ontag && tags.length > 0);

	// The image fades in when it has loaded. Until then the 480 px thumbnail (already in the browser from
	// the card) shows blurred, but only if the full image takes longer than a moment.
	let loadedSrc = $state('');
	const ready = $derived(!!src && loadedSrc === src);
	/** The image could not load (deleted file, ended link, offline): say so instead of a blank stage. */
	let failedSrc = $state('');
	const failed = $derived(!!src && failedSrc === src);

	// The note is one click away and stays open or closed from image to image, also next time.
	const NOTE_KEY = 'mb.viewerNote';
	const HINT_KEY = 'mb.zoomHintSeen';
	const stored = (key: string) => {
		try {
			return localStorage.getItem(key) === '1';
		} catch {
			return false;
		}
	};
	const store = (key: string, on: boolean) => {
		try {
			if (on) localStorage.setItem(key, '1');
			else localStorage.removeItem(key);
		} catch {
			/* private window: only this visit remembers */
		}
	};
	let showNote = $state(stored(NOTE_KEY));
	const noteText = $derived(note.trim());
	function toggleNote() {
		showNote = !showNote;
		store(NOTE_KEY, showNote);
	}
	/** The gesture hint is for the first visits only: it goes once the user has zoomed. */
	let hintSeen = $state(stored(HINT_KEY));
	const placeholder = $derived(src ? thumbUrl(src) : null);
	const prefetcher = new Prefetcher();
	$effect(() => () => prefetcher.stop());
	$effect(() => {
		if (ready) prefetcher.warm(neighbors);
	});

	const MIN = 0.02;
	type Handle = 'move' | 'n' | 's' | 'e' | 'w' | 'nw' | 'ne' | 'sw' | 'se' | 'new';

	let editing = $state(false);
	/** Width / height of the whole image, from the first of the image or its thumbnail to load. */
	let imageAspect = $state(0);
	/** What is shown: the crop, or the whole image while the crop tool is open. */
	const viewCrop = $derived(editing ? null : validCrop(crop));
	const ratio = $derived(cropAspect(viewCrop, imageAspect));
	let layer = $state<HTMLDivElement | null>(null);

	// ---------- zoom: wheel toward the cursor, drag to pan, pinch, double-click / Esc / 0 to reset ----------
	let view = $state<View>({ ...RESET });
	const zoomed = $derived(view.k > 1.001);
	/** Animate the change (double-click, buttons, keys); a wheel or a drag follows the hand at once. */
	let smooth = $state(false);
	let panning = $state(false);
	/** The large copy loads only once the user zooms in, and stays for this image. */
	const hiSrc = $derived(src ? hiResUrl(src) : null);
	let wantHi = $state(false);
	let hiLoaded = $state('');
	const hiReady = $derived(!!hiSrc && hiLoaded === hiSrc);
	/** The url the large copy loads from: hiSrc, with a new signature when the old one has ended
	 *  (a tab left open past it). Empty until known. */
	let hiUrl = $state('');
	$effect(() => {
		const want = wantHi && needsHi && hiSrc ? hiSrc : '';
		if (!want) return;
		void renewedUrl(pb, want).then((u) => {
			if (hiSrc === want) hiUrl = u;
		});
	});
	/** Pixel width of the large copy once it has loaded (0 before). */
	let hiNatural = $state(0);
	/** Pixel width of the shown image; it is the largest copy when there is no separate one. */
	let mainNatural = $state(0);
	/** Width of the whole image on screen at zoom 1 (with a crop, wider than the stage). */
	let layerW = $state(0);
	/** The large copy failed to load: the shown image is the largest there is. */
	let hiFailed = $state(false);
	/** The shown copy is the whole original: the 2048 px size only shrinks wider images (scale-down), so
	 *  a narrower answer is every pixel there is, and the 4096 px copy would be the same file again. */
	const mainIsFull = $derived(ready && mainNatural > 0 && mainNatural < 2048);
	/** A separate large copy would add pixels. */
	const needsHi = $derived(!!hiSrc && hiSrc !== src && !hiFailed && !mainIsFull);
	/** Zoom stops where one image pixel fills one screen pixel; Shift + wheel goes past it. */
	const capK = $derived(
		hiReady ? pixelCap(hiNatural, layerW) : !needsHi && ready ? pixelCap(mainNatural, layerW) : MAX_ZOOM
	);
	/** The zoom limit of a gesture: never below the current zoom, so a cap that arrives late (the large
	 *  copy loaded while zoomed past it) stops zooming in without pulling the picture back. */
	const zoomMax = () => Math.max(view.k, capK);
	$effect(() => {
		if ((zoomed || loupe) && needsHi) wantHi = true;
	});
	/** Proactively start loading the HD copy when the user reaches for zoom or loupe. */
	function warmHi() {
		if (needsHi) wantHi = true;
	}
	const saveData = () =>
		(globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection?.saveData === true;
	// A picture wider than 2048 px: load its large copy quietly a moment after the main one, so zooming
	// in is sharp at once. Low priority (see the hi image) while nobody zooms.
	$effect(() => {
		if (!ready || !needsHi || mainNatural < 2048 || wantHi || editing || saveData()) return;
		const timer = setTimeout(() => (wantHi = true), 450);
		return () => clearTimeout(timer);
	});
	/** The large copy has just replaced the shown one while zoomed: the HD badge pulses once. */
	let hiJustReady = $state(false);
	$effect(() => {
		// Only the arrival of the large copy starts it: a pan or zoom afterwards must not end the pulse.
		if (!hiReady || !untrack(() => (zoomed || loupe) && hiNatural > mainNatural)) return;
		hiJustReady = true;
		const timer = setTimeout(() => (hiJustReady = false), 1400);
		return () => {
			clearTimeout(timer);
			hiJustReady = false;
		};
	});
	/** Show the large copy only once the browser has decoded it, so the swap does not stall a frame. */
	function hiLoad(e: Event) {
		const img = e.currentTarget as HTMLImageElement;
		const target = hiSrc ?? '';
		const nat = img.naturalWidth;
		void (img.decode?.() ?? Promise.resolve())
			.catch(() => {})
			.then(() => {
				if (hiSrc === target) {
					hiNatural = nat;
					hiLoaded = target;
				}
			});
	}

	// ---------- loupe: hold Z (or the dock button) for a round magnifier that follows the pointer ----------
	const LOUPE = 220;
	const LOUPE_MAG = 2.5;
	let loupeKey = $state(false);
	let loupeOn = $state(false);
	const loupe = $derived(!editing && !!src && (loupeKey || loupeOn));
	let lastPtr = $state<{ x: number; y: number } | null>(null);
	const lens = $derived.by(() => {
		void view; // follow the picture while it zooms or pans under a still pointer
		if (!loupe || !lastPtr || !layer || !stage) return null;
		// The stage is the crop window: the loupe shows nothing outside it.
		const l = loupeView(lastPtr.x, lastPtr.y, layer.getBoundingClientRect(), stage.getBoundingClientRect(), LOUPE, LOUPE_MAG);
		return { ...l, cx: lastPtr.x, cy: lastPtr.y, img: hiReady && hiUrl ? hiUrl : src };
	});

	// A smaller window (rotation, resize) must not leave the picture panned off the stage.
	$effect(() => {
		if (!stage) return;
		const ro = new ResizeObserver(() => {
			const { w, h } = frameSize();
			const v = clampPan(view, w, h);
			if (v.x !== view.x || v.y !== view.y || v.k !== view.k) setView(v, false);
		});
		ro.observe(stage);
		return () => ro.disconnect();
	});
	const pointers = new Map<number, { x: number; y: number }>();
	/** When this image came up: the second click of a double-click that opened it must not zoom. */
	let shownAt = performance.now();
	let pinch: { dist: number; from: View; mid: { x: number; y: number } } | null = null;

	function frameSize() {
		const r = stage!.getBoundingClientRect();
		return { r, w: r.width, h: r.height };
	}
	function setView(v: View, animate: boolean) {
		smooth = animate;
		view = v;
	}
	/** Zoom by a factor around the centre (buttons and keys). */
	function zoomStep(factor: number) {
		if (!stage || editing) return;
		const { w, h } = frameSize();
		setView(zoomAt(view, factor, w / 2, h / 2, w, h, zoomMax()), true);
	}
	function resetZoom() {
		setView({ ...RESET }, true);
	}

	function attachWheel(el: HTMLElement) {
		const onWheel = (e: WheelEvent) => {
			if (editing || !stage) return;
			e.preventDefault();
			const { r, w, h } = frameSize();
			// A trackpad pinch arrives as a wheel event with ctrlKey and small deltas: zoom a bit faster.
			const f = wheelFactor(e.ctrlKey ? e.deltaY * 4 : e.deltaY, e.deltaMode);
			setView(zoomAt(view, f, e.clientX - r.left, e.clientY - r.top, w, h, e.shiftKey ? MAX_ZOOM : zoomMax()), false);
		};
		el.addEventListener('wheel', onWheel, { passive: false });
		return () => el.removeEventListener('wheel', onWheel);
	}

	function stageDown(e: PointerEvent) {
		if (editing) return down(e, 'new');
		if (!stage || (e.pointerType === 'mouse' && e.button !== 0)) return;
		e.preventDefault(); // no text selection while dragging
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		stage.setPointerCapture(e.pointerId);
		if (pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			const r = stage.getBoundingClientRect();
			pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, from: view, mid: { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top } };
		}
		panning = pointers.size === 1 && zoomed;
	}

	function stageMove(e: PointerEvent) {
		if (editing) return move(e);
		lastPtr = { x: e.clientX, y: e.clientY };
		// On touch the finger moves the loupe, not the picture.
		if (loupe && e.pointerType !== 'mouse') return;
		const last = pointers.get(e.pointerId);
		if (!last || !stage) return;
		const now = { x: e.clientX, y: e.clientY };
		pointers.set(e.pointerId, now);
		const { r, w, h } = frameSize();
		if (pinch && pointers.size === 2) {
			const [a, b] = [...pointers.values()];
			const mid = { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
			setView(pinchView(pinch.from, pinch.mid, mid, Math.hypot(a.x - b.x, a.y - b.y) / pinch.dist, w, h, zoomMax()), false);
		} else if (zoomed) {
			setView(panBy(view, now.x - last.x, now.y - last.y, w, h), false);
		}
	}

	function stageUp(e: PointerEvent) {
		if (editing) return up(e);
		if (!pointers.delete(e.pointerId)) return;
		if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
		if (pointers.size < 2) pinch = null;
		panning = false;
	}

	function stageDblClick(e: MouseEvent) {
		if (editing || !stage || performance.now() - shownAt < 500) return;
		if (zoomed) return resetZoom();
		const { r, w, h } = frameSize();
		setView(zoomTo(view, DBLCLICK_ZOOM, e.clientX - r.left, e.clientY - r.top, w, h, zoomMax()), true);
	}

	function measure(el: HTMLImageElement) {
		const done = () => {
			if (el.naturalWidth && el.naturalHeight) imageAspect = el.naturalWidth / el.naturalHeight;
		};
		if (el.complete) done();
		el.addEventListener('load', done);
		return () => el.removeEventListener('load', done);
	}
	let showMarks = $state(true);
	let hotMark = $state<number | null>(null);
	let box = $state<Crop>({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
	let stage = $state<HTMLDivElement | null>(null);
	let closeBtn = $state<HTMLButtonElement | null>(null);
	let drag: { handle: Handle; id: number; start: { x: number; y: number }; from: Crop } | null = null;

	// A new image (←/→) leaves crop mode.
	let shown = '';
	$effect(() => {
		if (src !== shown) {
			shown = src ?? '';
			failedSrc = '';
			editing = false;
			imageAspect = 0;
			view = { ...RESET };
			// The loupe may still be on: it needs the large copy of the new image too.
			wantHi = loupeOn || loupeKey;
			hiNatural = 0;
			hiLoaded = '';
			hiUrl = '';
			hiFailed = false;
			hiJustReady = false;
			shownAt = performance.now();
		}
	});

	// Focus goes back to what opened the viewer (a card, the expand button) when it closes. Read before
	// the close button takes the focus below.
	const opener = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null);
	$effect(() => () => {
		if (opener?.isConnected && opener !== document.body) opener.focus({ preventScroll: true });
	});
	$effect(() => {
		closeBtn?.focus();
	});
	$effect(() => {
		if (zoomed && !hintSeen) {
			hintSeen = true;
			store(HINT_KEY, true);
		}
	});

	let root = $state<HTMLDivElement | null>(null);
	/** Tab and Shift+Tab stay inside the viewer (it covers the page, which is not usable meanwhile). */
	function trapTab(e: KeyboardEvent) {
		if (!root) return;
		const items = [...root.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
			(el) => el.getClientRects().length > 0 || el === document.activeElement
		);
		if (!items.length) return;
		const first = items[0];
		const last = items[items.length - 1];
		const at = document.activeElement as HTMLElement | null;
		if (!at || !root.contains(at)) {
			e.preventDefault();
			(e.shiftKey ? last : first).focus();
		} else if (e.shiftKey && at === first) {
			e.preventDefault();
			last.focus();
		} else if (!e.shiftKey && at === last) {
			e.preventDefault();
			first.focus();
		}
	}

	const host = $derived.by(() => {
		try {
			return sourceUrl ? new URL(sourceUrl).hostname.replace(/^www\./, '') : '';
		} catch {
			return '';
		}
	});

	function startCrop() {
		view = { ...RESET };
		box = crop ? { ...crop } : { x: 0.1, y: 0.1, w: 0.8, h: 0.8 };
		editing = true;
	}

	function save() {
		const full = box.x <= 0.001 && box.y <= 0.001 && box.w >= 0.998 && box.h >= 0.998;
		oncrop?.(full ? null : round(box));
		editing = false;
	}

	const round = (c: Crop): Crop => {
		const r = (v: number) => Math.round(v * 10000) / 10000;
		const x = r(c.x), y = r(c.y);
		return { x, y, w: Math.min(r(c.w), 1 - x), h: Math.min(r(c.h), 1 - y) };
	};

	const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

	function point(e: PointerEvent) {
		const r = (layer ?? stage!).getBoundingClientRect();
		return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1) };
	}

	function down(e: PointerEvent, handle: Handle) {
		if (!editing || !stage || drag) return;
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		e.preventDefault();
		e.stopPropagation();
		const p = point(e);
		drag = { handle, id: e.pointerId, start: p, from: handle === 'new' ? { ...p, w: 0, h: 0 } : { ...box } };
		if (handle === 'new') box = { ...p, w: 0, h: 0 };
		stage.setPointerCapture(e.pointerId);
	}

	function move(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.id) return;
		const p = point(e);
		const f = drag.from;
		const dx = p.x - drag.start.x;
		const dy = p.y - drag.start.y;
		if (drag.handle === 'new') {
			box = { x: Math.min(f.x, p.x), y: Math.min(f.y, p.y), w: Math.abs(p.x - f.x), h: Math.abs(p.y - f.y) };
			return;
		}
		if (drag.handle === 'move') {
			box = { ...f, x: clamp(f.x + dx, 0, 1 - f.w), y: clamp(f.y + dy, 0, 1 - f.h) };
			return;
		}
		let { x, y, w, h } = f;
		const hd = drag.handle;
		if (hd.includes('w')) {
			const nx = clamp(f.x + dx, 0, f.x + f.w - MIN);
			w = f.w + (f.x - nx);
			x = nx;
		}
		if (hd.includes('e')) w = clamp(f.w + dx, MIN, 1 - f.x);
		if (hd.includes('n')) {
			const ny = clamp(f.y + dy, 0, f.y + f.h - MIN);
			h = f.h + (f.y - ny);
			y = ny;
		}
		if (hd.includes('s')) h = clamp(f.h + dy, MIN, 1 - f.y);
		box = { x, y, w, h };
	}

	function up(e: PointerEvent) {
		if (!drag || e.pointerId !== drag.id) return;
		if (stage?.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
		// A tap instead of a drag on empty space keeps the old frame.
		if (drag.handle === 'new' && (box.w < MIN || box.h < MIN)) box = drag.from.w ? drag.from : { ...(crop ?? { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }) };
		drag = null;
	}

	function onKey(e: KeyboardEvent) {
		if (e.key === 'Tab') {
			trapTab(e);
		} else if (e.key === 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			if (editing) editing = false;
			else if (zoomed) resetZoom();
			else onclose();
		} else if (editing && e.key === 'Enter') {
			e.preventDefault();
			save();
		} else if (!editing && oncrop && e.code === 'KeyC' && !e.metaKey && !e.ctrlKey && !e.altKey) {
			// e.code, so it also works with a Greek keyboard layout.
			e.preventDefault();
			startCrop();
		} else if (!editing && regions.length && e.code === 'KeyM' && !e.metaKey && !e.ctrlKey && !e.altKey) {
			e.preventDefault();
			showMarks = !showMarks;
		} else if (!editing && !e.metaKey && !e.ctrlKey && !e.altKey && (e.key === '+' || e.key === '=' || e.key === '-' || e.key === '0')) {
			e.preventDefault();
			if (e.key === '0') resetZoom();
			else zoomStep(e.key === '-' ? 1 / 1.5 : 1.5);
		} else if (!editing && src && e.code === 'KeyZ' && !e.metaKey && !e.ctrlKey && !e.altKey) {
			e.preventDefault();
			loupeKey = true;
		} else if (!editing && e.key === 'ArrowLeft' && onprev) {
			e.preventDefault();
			onprev();
		} else if (!editing && e.key === 'ArrowRight' && onnext) {
			e.preventDefault();
			onnext();
		}
	}

	const pc = (v: number) => `${v * 100}%`;
	const rect = (c: Crop) => `left:${pc(c.x)};top:${pc(c.y)};width:${pc(c.w)};height:${pc(c.h)}`;
	const HANDLES: Handle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
</script>

<svelte:window
	onkeydown={onKey}
	onkeyup={(e) => {
		if (e.code === 'KeyZ') loupeKey = false;
	}}
	onblur={() => (loupeKey = false)}
/>

<div class="viewer" class:hastags={showTags} role="dialog" aria-modal="true" aria-label={t('viewer.aria')} bind:this={root}>
	<header>
		<div class="meta">
			{#if host}
				<a href={sourceUrl} target="_blank" rel="noopener noreferrer" title={sourceUrl}>{host}<svg class="ext" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 3.5h7v7M12.5 3.5l-9 9" /></svg></a>
			{/if}
		</div>
		<div class="tools">
			{#if !editing && noteText}
				<button type="button" class="tool" class:on={showNote} aria-pressed={showNote} aria-controls="viewer-note" onclick={toggleNote}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 4.5h9M3.5 8h9M3.5 11.5h5.5" /></svg>
					{t('viewer.note')}
				</button>
			{/if}
			{#if !editing && regions.length}
				<button type="button" class="tool" class:on={showMarks} aria-pressed={showMarks} title={t('viewer.marks')} onclick={() => (showMarks = !showMarks)}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1" /></svg>
					{t('viewer.marksCount', { n: regions.length })}
				</button>
			{/if}
			{#if !editing && onedit}
				<button type="button" class="tool" title={t('viewer.editTitle')} onclick={onedit}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 13.5l.7-3L10.8 3a1.4 1.4 0 0 1 2 0l.2.2a1.4 1.4 0 0 1 0 2L5.5 12.8z M9.5 4.5l2 2" /></svg>
					{t('viewer.edit')}
				</button>
			{/if}
			{#if !editing && oncrop}
				<button type="button" class="tool" title={t('viewer.crop')} onclick={startCrop} disabled={!src}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.5v10.5h10.5M1.5 4h10.5v10.5" /></svg>
					{t('viewer.cropLabel')}
				</button>
			{/if}
			<button type="button" class="tool icon" aria-label={t('common.close')} title={t('panel.closeTitle')} onclick={onclose} bind:this={closeBtn}>
				<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" /></svg>
			</button>
		</div>
	</header>

	{#if showTags}
		<nav class="tagbar" class:off={editing} aria-label={t('viewer.tags')}>
			<button type="button" class="vchip" class:on={tag === null} aria-pressed={tag === null} onclick={() => ontag?.(null)} disabled={editing}>
				{t('viewer.allTags')}
			</button>
			{#each tags as c (c.tag)}
				<button
					type="button"
					class="vchip"
					class:on={tag === c.tag}
					aria-pressed={tag === c.tag}
					style:--c={c.color}
					onclick={() => ontag?.(c.tag)}
					disabled={editing}
				>
					<i class="dot" aria-hidden="true"></i>{c.label ?? c.tag}<span class="n">{c.count}</span>
				</button>
			{/each}
		</nav>
	{/if}

	<div class="frame">
		{#if src}
			<div
				class="stage"
				class:editing
				class:zoomed
				class:panning
				class:clip={editing || zoomed || !!viewCrop}
				style:--r={ratio}
				bind:this={stage}
				onpointerdown={stageDown}
				onpointermove={stageMove}
				onpointerup={stageUp}
				onpointercancel={stageUp}
				onpointerleave={() => (lastPtr = null)}
				ondblclick={stageDblClick}
				{@attach attachWheel}
				role="presentation"
			>
				<div class="zoom" class:smooth style:transform="translate({view.x}px, {view.y}px) scale({view.k})" style:--k={view.k}>
					<!-- The whole image; with a crop it is larger than the stage, which shows only the kept part. -->
					<div class="layer" bind:this={layer} bind:offsetWidth={layerW} style={placementStyle(viewCrop)}>
						{#if !ready && placeholder && placeholder !== src}
							<img class="ph" src={placeholder} alt="" aria-hidden="true" draggable="false" decoding="async" {@attach measure} />
						{/if}
						<img class="main" {src} {alt} draggable="false" decoding="async" fetchpriority="high" class:ready onload={(e) => {
							mainNatural = (e.currentTarget as HTMLImageElement).naturalWidth;
							loadedSrc = src ?? '';
							failedSrc = '';
						}} onerror={() => ((loadedSrc = src ?? ''), (failedSrc = src ?? ''))} {@attach measure} />
						{#if wantHi && needsHi && hiUrl}
							<img
								class="hi"
								class:ready={hiReady}
								src={hiUrl}
								alt=""
								aria-hidden="true"
								draggable="false"
								decoding="async"
								fetchpriority={zoomed || loupe ? 'high' : 'low'}
								onload={hiLoad}
								onerror={() => (hiFailed = true)}
							/>
						{/if}
						{#if editing}
							<div class="crop" style={rect(box)} onpointerdown={(e) => down(e, 'move')} role="presentation">
								<span class="third v1"></span><span class="third v2"></span>
								<span class="third h1"></span><span class="third h2"></span>
								{#each HANDLES as h (h)}
									<span class="handle {h}" onpointerdown={(e) => down(e, h)} role="presentation"></span>
								{/each}
							</div>
						{/if}
						{#if !editing && showMarks && regions.length}
							<svg class="shapes" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
								{#each regions as r, i (i)}
									{#if r.points}
										<polygon points={svgPoints(r.points)} class:hot={hotMark === i} />
									{:else}
										<rect x={r.x} y={r.y} width={r.w} height={r.h} class:hot={hotMark === i} />
									{/if}
								{/each}
							</svg>
							{#each regions as r, i (i)}
								<div
									class="mark"
									class:hot={hotMark === i}
									style={rect(r)}
									role="presentation"
									onpointerenter={() => (hotMark = i)}
									onpointerleave={() => (hotMark = null)}
								>
									<span class="mtag">
										<b>{i + 1}</b>
										{#if r.note?.trim()}<span class="mnote">{r.note}</span>{/if}
									</span>
								</div>
							{/each}
						{/if}
					</div>
				</div>
			</div>
			{#if failed}
				<p class="missing over" role="status">{t('viewer.unavailable')}</p>
			{/if}
		{:else}
			<p class="missing">{t('viewer.unavailable')}</p>
		{/if}

		{#if showNote && noteText && !editing}
			<!-- Over the bottom of the picture, so opening it does not shrink or move the image. -->
			<p class="vnote" id="viewer-note">{noteText}</p>
		{/if}
	</div>

	{#if lens}
		<div class="loupe" aria-hidden="true" style:left="{lens.cx}px" style:top="{lens.cy}px">
			<div
				class="lwin"
				style:left="{lens.win.x}px"
				style:top="{lens.win.y}px"
				style:width="{lens.win.w}px"
				style:height="{lens.win.h}px"
				style:background-image={`url(${JSON.stringify(lens.img)})`}
				style:background-size="{lens.bg.w}px {lens.bg.h}px"
				style:background-position="{lens.bg.x}px {lens.bg.y}px"
			></div>
		</div>
	{/if}
	<footer>
		{#if !editing && (onprev || onnext)}
			<div class="pager">
				<button type="button" class="nav prev" aria-label={t('viewer.prev')} title={t('panel.prevTitle')} onclick={onprev} disabled={!onprev}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3L5 8l5 5" /></svg>
				</button>
				{#if position}
					<span class="pos" aria-live="polite">{position.n} / {position.of}</span>
				{/if}
				<button type="button" class="nav next" aria-label={t('viewer.next')} title={t('panel.nextTitle')} onclick={onnext} disabled={!onnext}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3l5 5-5 5" /></svg>
				</button>
			</div>
		{/if}
		{#if editing}
			<p class="hint">{t('viewer.cropHint')}{#if gif || isGifUrl(src)}{' '}{t('viewer.cropGifHint')}{/if}</p>
			<div class="actions">
				<button type="button" class="tool" onclick={() => ((box = { x: 0, y: 0, w: 1, h: 1 }), save())}>{t('viewer.noCrop')}</button>
				<button type="button" class="tool" onclick={() => (editing = false)}>{t('common.cancel')}</button>
				<button type="button" class="tool primary" onclick={save}>{t('common.save')} <span class="kbd">↵</span></button>
			</div>
		{:else if src}
			{#if onsimilar && similar.length}
				<nav class="similar" aria-label={t('similar.title')}>
					<span class="slabel">{t('viewer.similar')}</span>
					{#each similar as s (s.id)}
						<button type="button" class="sim" title={t('viewer.showSimilar')} onclick={() => onsimilar(s.id)}>
							<img src={s.src} alt="" loading="lazy" draggable="false" />
						</button>
					{/each}
				</nav>
			{:else}
				<p class="hint" class:gone={hintSeen}>{t('viewer.zoomHint')}</p>
			{/if}
			<div class="zoombar" role="group" aria-label={t('viewer.zoom')}>
				<button type="button" class="tool icon" aria-label={t('viewer.zoomOut')} title={`${t('viewer.zoomOut')} (−)`} disabled={!zoomed} onclick={() => zoomStep(1 / 1.5)}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9" /></svg>
				</button>
				<button type="button" class="level" title={view.k >= capK - 0.01 && capK < MAX_ZOOM ? t('viewer.atPixels') : `${t('viewer.zoomReset')} (0)`} disabled={!zoomed} onclick={resetZoom} aria-live="polite">
					{Math.round(view.k * 100)}%{#if (zoomed || loupe) && needsHi}{#if !hiReady}<span class="hdbadge loading" title={t('viewer.hiLoading')}><i class="hds" aria-hidden="true"></i>HD</span>{:else if hiNatural > mainNatural}<span class="hdbadge ready" class:pop={hiJustReady} title={t('viewer.hiReady')}>HD</span>{/if}{/if}
				</button>
				<button type="button" class="tool icon" aria-label={t('viewer.zoomIn')} title={`${t('viewer.zoomIn')} (+)`} disabled={view.k >= capK - 0.01} onpointerenter={warmHi} onfocus={warmHi} onclick={() => zoomStep(1.5)}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8h9M8 3.5v9" /></svg>
				</button>
				<button type="button" class="tool loupebtn" class:on={loupeOn} aria-pressed={loupeOn} title={t('viewer.loupeTitle')} onpointerenter={warmHi} onfocus={warmHi} onclick={() => (loupeOn = !loupeOn)}>
					<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="M10.3 10.3l3.2 3.2" /></svg>
					{t('viewer.loupe')}
				</button>
			</div>
		{/if}
	</footer>
</div>

<style>
	/* Always dark: a photo reads best on a near-black ground, whatever the app theme. */
	.viewer {
		position: fixed;
		inset: 0;
		z-index: 100;
		display: grid;
		grid-template-rows: auto 1fr auto;
		background: rgb(12 11 10);
		color: rgb(236 232 224);
		color-scheme: dark;
		animation: fade 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes fade {
		from { opacity: 0; }
	}
	header,
	footer {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 12px 16px;
		min-height: 56px;
	}
	header {
		flex-wrap: wrap;
	}
	.meta {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.meta:empty {
		display: none;
	}
	.tools {
		margin-left: auto;
		flex-wrap: wrap;
		justify-content: flex-end;
	}
	.meta a {
		color: rgb(236 232 224 / 0.75);
		font-size: 13px;
		text-decoration: none;
	}
	.meta .ext {
		width: 11px;
		height: 11px;
		margin-left: 5px;
		vertical-align: -1px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.8;
		stroke-linecap: round;
	}
	.meta a:hover {
		color: rgb(236 232 224);
		text-decoration: underline;
	}
	.tools,
	.actions {
		display: flex;
		gap: 8px;
		align-items: center;
	}
	.tool {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 36px;
		padding: 0 14px;
		border-radius: var(--r-ctl);
		border: 1px solid rgb(255 255 255 / 0.16);
		background: rgb(255 255 255 / 0.06);
		color: inherit;
		font: inherit;
		font-size: 14px;
		cursor: pointer;
		transition: background 150ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.tool:hover:not(:disabled) {
		background: rgb(255 255 255 / 0.14);
	}
	.tool:disabled {
		opacity: 0.4;
		cursor: default;
	}
	.tool.icon {
		width: 36px;
		padding: 0;
		justify-content: center;
	}
	.tool.primary {
		background: var(--accent);
		border-color: var(--accent);
		color: #fff;
	}
	.tool.primary:hover {
		background: var(--accent);
		filter: brightness(1.08);
	}
	.tool svg,
	.nav svg {
		width: 16px;
		height: 16px;
		fill: none;
		stroke: currentColor;
		stroke-width: 1.6;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.kbd {
		font-size: 12px;
		opacity: 0.8;
	}
	.viewer.hastags {
		grid-template-rows: auto auto 1fr auto;
	}
	.tagbar {
		display: flex;
		gap: 6px;
		align-items: center;
		justify-content: safe center;
		overflow-x: auto;
		scrollbar-width: none;
		padding: 0 16px 10px;
		transition: opacity 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.tagbar.off {
		opacity: 0.3;
	}
	.vchip {
		--c: rgb(236 232 224);
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		height: 30px;
		padding: 0 12px;
		border-radius: 999px;
		border: 1px solid rgb(236 232 224 / 0.16);
		background: rgb(236 232 224 / 0.06);
		color: rgb(236 232 224 / 0.8);
		font: inherit;
		font-size: 13px;
		white-space: nowrap;
		cursor: pointer;
		transition:
			background-color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
			border-color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1),
			color 0.15s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.vchip:hover:not(:disabled) {
		background: rgb(236 232 224 / 0.12);
		color: rgb(236 232 224);
	}
	.vchip.on {
		background: color-mix(in srgb, var(--c) 28%, transparent);
		border-color: color-mix(in srgb, var(--c) 80%, transparent);
		color: rgb(250 248 244);
	}
	.vchip:focus-visible {
		outline: 2px solid rgb(236 232 224 / 0.8);
		outline-offset: 2px;
	}
	.vchip .dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--c);
	}
	.vchip .n {
		font-variant-numeric: tabular-nums;
		opacity: 0.6;
	}
	.pager {
		display: flex;
		align-items: center;
		gap: 12px;
		flex: none;
	}
	.pos {
		min-width: 6ch;
		text-align: center;
		font-size: 14px;
		font-variant-numeric: tabular-nums;
		color: rgb(236 232 224 / 0.8);
	}
	.frame {
		position: relative;
		display: grid;
		place-items: center;
		min-height: 0;
		padding: 0 64px;
		container-type: size;
	}
	/* The stage has the shape of what is shown (the crop, or the whole image in the crop tool) and is as
	   large as fits; the layer inside holds the whole image and everything placed on it. */
	.stage {
		position: relative;
		aspect-ratio: var(--r);
		width: min(100cqw, calc(100cqh * var(--r)));
		line-height: 0;
		touch-action: none;
		user-select: none;
		border-radius: var(--r-img);
	}
	.stage.clip {
		overflow: hidden;
	}
	.layer {
		position: absolute;
	}
	.layer img {
		position: absolute;
		inset: 0;
		display: block;
		width: 100%;
		height: 100%;
	}
	.main,
	.layer .hi {
		opacity: 0;
	}
	.main.ready {
		opacity: 1;
		transition: opacity 140ms ease-out;
	}
	/* The large copy fades in over the shown one (already decoded, see hiLoad). */
	.layer .hi {
		transition: opacity 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.layer .hi.ready {
		opacity: 1;
	}
	.zoom {
		position: absolute;
		inset: 0;
		transform-origin: 0 0;
	}
	.zoom.smooth {
		transition: transform 200ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@media (prefers-reduced-motion: reduce) {
		.zoom.smooth {
			transition: none;
		}
	}
	.stage:not(.editing) {
		cursor: zoom-in;
	}
	.stage.zoomed:not(.editing) {
		cursor: grab;
	}
	.stage.panning:not(.editing) {
		cursor: grabbing;
	}
	.zoombar {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 3px;
		border-radius: var(--r-pill);
		border: 1px solid rgb(255 255 255 / 0.12);
		background: rgb(255 255 255 / 0.04);
	}
	.zoombar .tool.icon {
		width: 32px;
		min-height: 32px;
		border-radius: var(--r-pill);
		border-color: transparent;
		background: none;
	}
	.zoombar .tool.icon:hover:not(:disabled) {
		background: rgb(255 255 255 / 0.12);
	}
	.zoombar .level {
		position: relative;
		min-width: 64px;
		height: 32px;
		border: 0;
		border-radius: var(--r-pill);
		background: none;
		color: inherit;
		font: inherit;
		font-size: 13px;
		font-variant-numeric: tabular-nums;
		cursor: pointer;
	}
	.zoombar .level:hover:not(:disabled) {
		background: rgb(255 255 255 / 0.12);
	}
	.zoombar .level:disabled {
		cursor: default;
		color: rgb(236 232 224 / 0.6);
	}
	/* HD: the large copy is loading (muted, small spinner) or shows now (accent, one pulse). */
	.hdbadge {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		margin-left: 6px;
		padding: 1px 5px;
		border-radius: var(--r-pill);
		border: 1px solid rgb(255 255 255 / 0.18);
		font-size: 10px;
		font-weight: 600;
		letter-spacing: 0.04em;
		line-height: 1.3;
		vertical-align: 1px;
		transition: color 0.22s ease-out, border-color 0.22s ease-out, background-color 0.22s ease-out;
	}
	.hdbadge.loading {
		color: rgb(236 232 224 / 0.55);
	}
	.hdbadge.ready {
		color: var(--accent);
		border-color: color-mix(in srgb, var(--accent) 55%, transparent);
		background: color-mix(in srgb, var(--accent) 12%, transparent);
	}
	.hdbadge.pop {
		animation: hdPop 0.6s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.hds {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		border: 1.5px solid currentColor;
		border-right-color: transparent;
		animation: hdSpin 0.8s linear infinite;
	}
	@keyframes hdSpin {
		to { transform: rotate(360deg); }
	}
	@keyframes hdPop {
		0% { transform: scale(1); }
		40% { transform: scale(1.18); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent); }
		100% { transform: scale(1); box-shadow: 0 0 0 0 transparent; }
	}
	@media (prefers-reduced-motion: reduce) {
		.hdbadge.pop,
		.hds {
			animation: none;
		}
	}
	/* The cached 480px thumbnail shows immediately at 0ms while the sharp viewer copy loads on top. */
	.ph {
		filter: blur(2px);
		opacity: 1;
		pointer-events: none;
	}
	.stage.editing {
		cursor: crosshair;
	}
	.crop {
		position: absolute;
		cursor: move;
		outline: 1.5px solid #fff;
		/* Dim everything outside the frame. */
		box-shadow: 0 0 0 9999px rgb(0 0 0 / 0.58);
	}
	.third {
		position: absolute;
		background: rgb(255 255 255 / 0.35);
		pointer-events: none;
	}
	.third.v1, .third.v2 { top: 0; bottom: 0; width: 1px; }
	.third.v1 { left: 33.333%; }
	.third.v2 { left: 66.666%; }
	.third.h1, .third.h2 { left: 0; right: 0; height: 1px; }
	.third.h1 { top: 33.333%; }
	.third.h2 { top: 66.666%; }
	/* 32px hit area, 12px visible mark. */
	.handle {
		position: absolute;
		width: 32px;
		height: 32px;
		margin: -16px 0 0 -16px;
	}
	.handle::after {
		content: '';
		position: absolute;
		inset: 10px;
		background: #fff;
		border-radius: 2px;
		box-shadow: 0 0 0 1px rgb(0 0 0 / 0.35);
	}
	.handle.nw { left: 0; top: 0; cursor: nwse-resize; }
	.handle.n { left: 50%; top: 0; cursor: ns-resize; }
	.handle.ne { left: 100%; top: 0; cursor: nesw-resize; }
	.handle.e { left: 100%; top: 50%; cursor: ew-resize; }
	.handle.se { left: 100%; top: 100%; cursor: nwse-resize; }
	.handle.s { left: 50%; top: 100%; cursor: ns-resize; }
	.handle.sw { left: 0; top: 100%; cursor: nesw-resize; }
	.handle.w { left: 0; top: 50%; cursor: ew-resize; }
	.handle.n::after, .handle.s::after { inset: 13px 8px; }
	.handle.e::after, .handle.w::after { inset: 8px 13px; }
	.nav {
		position: absolute;
		top: 50%;
		transform: translateY(-50%);
		width: 44px;
		height: 44px;
		border-radius: var(--r-pill);
		border: 1px solid rgb(255 255 255 / 0.16);
		background: rgb(255 255 255 / 0.06);
		color: inherit;
		display: grid;
		place-items: center;
		cursor: pointer;
	}
	.nav:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.nav:hover:not(:disabled) {
		background: rgb(255 255 255 / 0.14);
	}
	.nav.prev { left: 12px; }
	.nav.next { right: 12px; }
	.hint {
		margin: 0;
		font-size: 13px;
		color: rgb(236 232 224 / 0.7);
	}
	footer {
		user-select: none;
	}
	/* Round magnifier: 220 px at 2.5x, showing the large copy's pixels. */
	.loupe {
		position: fixed;
		z-index: 2;
		width: 220px;
		height: 220px;
		transform: translate(-50%, -50%);
		border-radius: 50%;
		border: 1px solid var(--line-strong);
		box-shadow: 0 12px 32px -12px rgb(0 0 0 / 0.3), 0 0 0 1px var(--line);
		background-color: rgb(12 11 10);
		overflow: hidden;
		pointer-events: none;
	}
	.lwin {
		position: absolute;
		background-repeat: no-repeat;
	}
	.viewer:has(.loupe) .stage:not(.editing) {
		cursor: none;
	}
	.zoombar .loupebtn {
		min-height: 32px;
		border-radius: var(--r-pill);
		border-color: transparent;
		background: none;
	}
	.zoombar .loupebtn.on {
		background: rgb(255 255 255 / 0.16);
	}
	footer:empty {
		min-height: 0;
		padding: 0;
	}
	.missing {
		color: rgb(236 232 224 / 0.7);
	}
	.missing.over {
		position: absolute;
		margin: 0;
	}
	.hint.gone {
		visibility: hidden;
	}
	/* Images alike, from the same project: small, so the picture stays the subject. */
	.similar {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		overflow-x: auto;
		scrollbar-width: none;
	}
	.slabel {
		margin-right: 4px;
		color: rgb(236 232 224 / 0.6);
		font-size: 12.5px;
		white-space: nowrap;
	}
	.sim {
		flex: none;
		width: 44px;
		height: 44px;
		padding: 0;
		overflow: hidden;
		border: 1px solid rgb(255 255 255 / 0.14);
		border-radius: 6px;
		background: rgb(255 255 255 / 0.06);
		opacity: 0.8;
		transition: opacity 0.15s, border-color 0.15s;
	}
	.sim:hover,
	.sim:focus-visible {
		opacity: 1;
		border-color: rgb(255 255 255 / 0.6);
	}
	.sim img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.vnote {
		position: absolute;
		bottom: 12px;
		left: 50%;
		z-index: 1;
		transform: translateX(-50%);
		width: max-content;
		max-width: min(68ch, calc(100vw - 32px));
		max-height: 30vh;
		margin: 0;
		padding: 10px 14px;
		overflow: auto;
		border-radius: 10px;
		background: rgb(12 11 10 / 0.82);
		box-shadow: 0 0 0 1px rgb(255 255 255 / 0.12);
		font-size: 14px;
		line-height: 1.5;
		white-space: pre-wrap;
	}
	@media (max-width: 640px) {
		.tools .tool { min-height: 44px; padding: 0 8px; }
		.tools .tool:not(.icon) svg { display: none; }
		.tools .icon { width: 44px; }
		.frame { padding: 0 8px; }
		.tagbar { justify-content: flex-start; }
		.nav { position: static; transform: none; }
		.pager { align-self: center; }
		.pager ~ .hint { display: none; }
		footer { flex-direction: column; align-items: stretch; }
		.zoombar { align-self: center; }
		.actions { justify-content: flex-end; flex-wrap: wrap; }
	}
	@media (prefers-reduced-motion: reduce) {
		.viewer { animation: none; }
	}
	/* Marks: the shape is an SVG outline; an invisible box over it holds the number and note. */
	.shapes {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		pointer-events: none;
	}
	.shapes :is(polygon, rect) {
		fill: rgb(255 255 255 / 0.06);
		stroke: rgb(255 255 255 / 0.9);
		/* The zoom is a CSS transform, which non-scaling-stroke does not undo: divide by the zoom. */
		stroke-width: calc(1.5 / var(--k, 1));
		vector-effect: non-scaling-stroke;
		stroke-linejoin: round;
		filter: drop-shadow(0 0 1px rgb(0 0 0 / 0.7));
		transition: fill 160ms ease, stroke-width 160ms ease;
	}
	.shapes :is(polygon, rect).hot {
		fill: rgb(255 255 255 / 0.16);
		stroke-width: calc(2.5 / var(--k, 1));
	}
	.mark {
		position: absolute;
		pointer-events: auto;
	}
	.mtag {
		position: absolute;
		left: 0;
		top: 0;
		/* Labels keep their size on screen at any zoom. */
		scale: calc(1 / var(--k, 1));
		transform-origin: 0 0;
		display: flex;
		align-items: stretch;
		max-width: max(100%, 14rem);
		font: 600 12px/1 system-ui, sans-serif;
		pointer-events: none;
		transform: translateY(-100%);
	}
	.mtag b {
		flex: none;
		padding: 4px 7px;
		background: rgb(236 232 224);
		color: rgb(12 11 10);
		border-radius: 3px 0 0 3px;
		font-variant-numeric: tabular-nums;
	}
	.mtag b:last-child {
		border-radius: 3px;
	}
	.mnote {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 500;
		padding: 4px 8px;
		background: rgb(12 11 10 / 0.82);
		color: rgb(236 232 224);
		border-radius: 0 3px 3px 0;
	}
	.mark.hot .mnote {
		white-space: normal;
		overflow: visible;
	}
	.mark.hot {
		z-index: 2;
	}
	.tool.on {
		background: rgb(236 232 224 / 0.16);
	}
</style>
