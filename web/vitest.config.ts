import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';

export default defineConfig({
	// Compiles runes in *.svelte.ts modules (tests/viewer.svelte.test.ts).
	plugins: [svelte()],
	tsconfig: './tsconfig.json',
	resolve: { alias: [{ find: '$app/env/public', replacement: fileURLToPath(new URL('./tests/env-public.ts', import.meta.url)) }, { find: /^#lib\/(.*)\.js$/, replacement: fileURLToPath(new URL('./src/lib/$1', import.meta.url)) }] },
	test: {
		include: ['tests/**/*.test.ts'],
		testTimeout: 20000,
		globalSetup: ['tests/pb-server.ts'],
		// Node 22 has EventSource (PocketBase realtime) only behind this flag.
		execArgv: ['--experimental-eventsource']
	}
});
