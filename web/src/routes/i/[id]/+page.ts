import { error } from '@sveltejs/kit';
import { invalidate } from '$app/navigation';
import type { PageLoad } from './$types.js';
import { peekCached, swrLoad } from '#lib/datacache.js';
import { getInspiration, imageUrls, listProjects, listSourceProjectNames, userTags } from '#lib/inspirations.js';
import { sourceProjectNames } from '#lib/sourceProjects.js';
import type { Inspiration, Project } from '#lib/types.js';
import { t } from '#lib/i18n.js';

export const load: PageLoad = async ({ params, parent, depends }) => {
	depends('moodboard:data');
	const { pb, user } = await parent();
	const uid = user?.id;
	const refresh = () => void invalidate('moodboard:data');

	// Reuse cached projects & source project names when the user came from Home/Map/Sources,
	// avoiding 3 redundant network round-trips on every image open.
	const cachedRows = uid ? peekCached<{ projects: Project[]; inspirations: Inspiration[] }>(`rows:${uid}`) : undefined;

	const [row, projects, tags, sourceProjects] = await Promise.all([
		getInspiration(pb, params.id),
		cachedRows ? Promise.resolve(cachedRows.projects) : listProjects(pb),
		uid ? swrLoad(`tags:${uid}`, () => userTags(pb), refresh).catch(() => []) : userTags(pb).catch(() => []),
		cachedRows ? Promise.resolve(sourceProjectNames(cachedRows.inspirations)) : listSourceProjectNames(pb).catch(() => [])
	]);
	if (!row) error(404, t('item.notFound'));

	const urls = await imageUrls(pb, [row]);

	return {
		inspiration: row,
		imageUrl: urls[row.image_path] ?? null,
		projects,
		tags,
		sourceProjects
	};
};
