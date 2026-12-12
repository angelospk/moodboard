import type { PageLoad } from './$types.js';
import { listProjects, userTags } from '#lib/inspirations.js';
import { recentProject } from '#lib/shared/save.js';

export const load: PageLoad = async ({ parent }) => {
	const { pb } = await parent();
	const [projects, tags, latest] = await Promise.all([
		listProjects(pb),
		userTags(pb).catch(() => []),
		// The newest image's project: the form starts there (see recentProject).
		pb
			.collection('inspirations')
			.getList<{ project_id: string; created_at: string }>(1, 1, { sort: '-created_at', fields: 'project_id,created_at' })
			.then((r) => r.items[0] ?? null)
			.catch(() => null)
	]);
	return { projects, tags, projectId: recentProject(projects, latest) };
};
