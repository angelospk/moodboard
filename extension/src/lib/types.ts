/** The id of one of the user's levels (collection "levels"). */
export type Level = string;

export interface LevelRow {
	id: string;
	name: string;
}

export interface Project {
	id: string;
	name: string;
	description: string;
	created_at: string;
	archived?: boolean;
}

/** Normalize a mime string: lowercase, strip parameters. */
export function normalizeMime(mime: string): string {
	return mime.split(';')[0]!.trim().toLowerCase();
}
