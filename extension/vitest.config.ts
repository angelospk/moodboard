import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

// Plain unit tests: no WXT build, no browser. `browser` is stubbed per test file.
export default defineConfig({
	resolve: {
		alias: {
			'@shared': fileURLToPath(new URL('../web/src/lib/shared', import.meta.url)),
			'@': fileURLToPath(new URL('./src', import.meta.url))
		}
	},
	test: { include: ['tests/**/*.test.ts'] }
});
