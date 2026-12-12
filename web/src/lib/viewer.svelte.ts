// Full-screen viewer state, the same for the owner's map and the public board: which image is shown,
// which zone the arrows step through, and the navigation props ImageViewer takes.
import { neighborUrls } from './prefetch.js';
import type { Inspiration } from './types.js';

export class BoardViewer {
	id = $state<string | null>(null);
	/** Zone the arrows step through (a tag or a concept group); null = every image. */
	tag = $state<string | null>(null);
	#listFor: (tag: string | null) => Inspiration[];
	#zoneOf: (id: string) => string | null | undefined;
	readonly list = $derived.by(() => this.#listFor(this.tag));
	readonly index = $derived(this.id ? this.list.findIndex((i) => i.id === this.id) : -1);
	readonly item = $derived(this.index >= 0 ? this.list[this.index] : null);

	/** `listFor(null)` is every image on the board, in board order; `zoneOf` is an image's zone. */
	constructor(listFor: (tag: string | null) => Inspiration[], zoneOf: (id: string) => string | null | undefined) {
		this.#listFor = listFor;
		this.#zoneOf = zoneOf;
	}

	/** Open an image, limited to its zone. */
	open(id: string | null) {
		this.tag = (id && this.#zoneOf(id)) || null;
		this.id = id;
	}

	close() {
		this.id = null;
	}

	step(dir: -1 | 1) {
		const next = this.list[this.index + dir];
		if (next) this.id = next.id;
	}

	/** Another zone chip: stay on the image when it is in that zone, else go to the zone's first image. */
	pick(tag: string | null) {
		const list = this.#listFor(tag);
		if (!list.length) return;
		this.tag = tag;
		if (!list.some((i) => i.id === this.id)) this.id = list[0].id;
	}

	/** A similar image: shown in the current zone when it is there, else among every image. */
	show(id: string) {
		if (this.list.some((i) => i.id === id)) this.id = id;
		else if (this.#listFor(null).some((i) => i.id === id)) {
			this.tag = null;
			this.id = id;
		}
	}

	/** The shown image left its zone (tag removed, filtered out): show it among every image when it is
	 *  still on the board, else close. Call it from an effect when the rows can change. */
	heal() {
		if (!this.id || this.index >= 0) return;
		if (this.tag !== null && this.#listFor(null).some((i) => i.id === this.id)) this.tag = null;
		else this.id = null;
	}

	/** Navigation props for ImageViewer. */
	nav(urlOf: (i: Inspiration) => string | null) {
		const { list, index } = this;
		return {
			tag: this.tag,
			position: { n: index + 1, of: list.length },
			neighbors: neighborUrls(list, index, urlOf),
			ontag: (tag: string | null) => this.pick(tag),
			onclose: () => this.close(),
			onprev: index > 0 ? () => this.step(-1) : undefined,
			onnext: index < list.length - 1 ? () => this.step(1) : undefined
		};
	}
}
