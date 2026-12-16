// Test settings shared by every package. Each packages/<name>/vitest.config.ts
// re-exports this, so `npm test` inside a package and the root vitest.config.ts
// (which runs every package as a project) use the same settings. Paths resolve
// against the package directory, which is each project's root.
import { fileURLToPath } from 'node:url';
import { defineProject } from 'vitest/config';

export default defineProject({
  // Workspace packages resolve to their source, as in each tsconfig, so tests
  // never run against a stale dist.
  resolve: {
    alias: {
      '@bates-solutions/content-core': fileURLToPath(
        new URL('./packages/content-core/src/index.ts', import.meta.url)
      ),
      '@bates-solutions/content-dynamodb': fileURLToPath(
        new URL('./packages/content-dynamodb/src/index.ts', import.meta.url)
      ),
      '@bates-solutions/content-indexnow': fileURLToPath(
        new URL('./packages/content-indexnow/src/index.ts', import.meta.url)
      ),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.{test,spec}.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.{test,spec}.ts', 'src/**/index.ts', 'src/**/types.ts'],
    },
  },
});
