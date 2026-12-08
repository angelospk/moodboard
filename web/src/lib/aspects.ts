// Per-viewer cache of image shapes (width / height), so a board can lay out its cards at their real
// size before the pictures load, instead of moving them as each one arrives. A convenience only:
// without storage the cache starts empty and the board measures as before.

const KEY = 'mb.aspects';
const MAX = 4000;

interface Store {
	getItem(k: string): string | null;
	setItem(k: string, v: string): void;
}

let store: Store | null = null;
let shapes: Map<string, number> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

const usable = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0.02 && v < 50;

function load(): Map<string, number> {
	if (shapes) return shapes;
	shapes = new Map();
	try {
		store ??= typeof localStorage === 'undefined' ? null : localStorage;
		const raw = store?.getItem(KEY);
		const obj = raw ? JSON.parse(raw) : null;
		if (obj && typeof obj === 'object') for (const [k, v] of Object.entries(obj)) if (usable(v)) shapes.set(k, v);
	} catch {
		/* no storage or bad data: start empty */
	}
	return shapes;
}

function save() {
	if (!store) return;
	try {
		store.setItem(KEY, JSON.stringify(Object.fromEntries(load())));
	} catch {
		/* full or blocked: keep the shapes in memory */
	}
}

/** Width / height of an image seen before, or undefined. */
export function aspectOf(id: string): number | undefined {
	return load().get(id);
}

/** Remember an image's shape. Writes to storage are batched. */
export function rememberAspect(id: string, ar: number) {
	if (!usable(ar)) return;
	const m = load();
	if (m.get(id) === ar) return;
	m.delete(id);
	m.set(id, ar);
	while (m.size > MAX) m.delete(m.keys().next().value as string);
	clearTimeout(timer);
	timer = setTimeout(save, 400);
}

/** Tests: start over with this storage (a Map works). */
export function resetAspects(s: Map<string, string> | Store | null) {
	clearTimeout(timer);
	shapes = null;
	store =
		s instanceof Map
			? { getItem: (k) => s.get(k) ?? null, setItem: (k, v) => void s.set(k, v) }
			: s;
}
