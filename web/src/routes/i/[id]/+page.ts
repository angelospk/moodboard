import { error, redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types.js';
import { getInspiration } from '#lib/inspirations.js';
import { editorHref } from '#lib/shared/save.js';
import { t } from '#lib/i18n.js';

// Old links (extension, bookmarks) open the one editor: the side panel on the map of the image's project.
export const load: PageLoad = async ({ params, parent }) => {
	const { pb } = await parent();
	const row = await getInspiration(pb, params.id);
	if (!row) error(404, t('item.notFound'));
	redirect(307, editorHref(row));
};
