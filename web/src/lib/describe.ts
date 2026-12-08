// When the app offers a new draft of a project's description. The description never changes by itself
// (it is the owner's text); the app only notices that the project has grown since it was written.

/** New images needed before the app speaks up. */
export const NUDGE_MIN = 5;
/** ... and they must be this share of the images the description was written for. */
export const NUDGE_SHARE = 0.25;

/**
 * The number of images to mention in the offer, or 0 for no offer.
 * `described` is the image count when the description was last saved (or the offer dismissed).
 */
export function descriptionNudge({ images, described, hasText }: { images: number; described: number; hasText: boolean }): number {
	const added = images - described;
	if (added < NUDGE_MIN || added < NUDGE_SHARE * Math.max(described, 1)) return 0;
	return hasText ? added : images; // no text: every image waits for a description
}
