// Build-time settings. PB_URL (the API address) is the one source for the app ($app/env/public) and app.html.
import { defineEnvVars } from '@sveltejs/kit/env';

export const variables = defineEnvVars({
	PB_URL: { public: true, static: true, schema: (v: string | undefined) => v || 'https://moodboard-api.haroldpoi.dev' }
});
