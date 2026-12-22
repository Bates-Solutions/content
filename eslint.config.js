// One flat config for every package. ESLint 10 looks for the config starting
// from each linted file's directory, so `npm run lint` inside packages/<name>
// (which runs `eslint src`) finds this file. The typescript-eslint project
// service picks the nearest tsconfig.json for each file, so every package is
// type-checked against its own tsconfig.
//
// Hoisting puts every package's dependencies in the root node_modules, so an
// undeclared import still resolves and type-checks.
// import-x/no-extraneous-dependencies checks each import against the nearest
// package.json, which is the package's own. devDependencies count only in tests
// and config files.
import eslint from '@eslint/js';
import { defineConfig } from 'eslint/config';
import prettierConfig from 'eslint-config-prettier';
import importX from 'eslint-plugin-import-x';
import { existsSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import path from 'node:path';
import tseslint from 'typescript-eslint';

// The rule skips any import it cannot resolve, and a normal resolver cannot
// resolve a workspace package before it is built (its exports point at dist/),
// or it follows the symlink out of node_modules and the import stops counting as
// external. This resolver only finds the imported package's directory under the
// nearest node_modules, which is all the rule needs to read the package name.
const packageDirResolver = {
  interfaceVersion: 3,
  name: 'package-dir',
  resolve(source, file) {
    if (isBuiltin(source)) return { found: true, path: null };
    if (source.startsWith('.') || path.isAbsolute(source)) return { found: false };
    const parts = source.split('/');
    const name = source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
      const pkg = path.join(dir, 'node_modules', name, 'package.json');
      if (existsSync(pkg)) return { found: true, path: pkg };
      if (path.dirname(dir) === dir) return { found: false };
    }
  },
};

const nodeBuiltinMessage =
  'content-core, content-seo and the content-tiptap renderer run in Lambda, edge runtimes and browsers: use web APIs, not Node built-ins.';
const tiptapMessage =
  'The renderer runs where the editor is not loaded: no @tiptap/* imports. Editor code goes outside src/render.';

export default defineConfig(
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/coverage/**',
      '**/*.config.js',
      '**/*.config.ts',
      'vitest.shared.ts',
    ],
  },
  eslint.configs.recommended,
  tseslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  prettierConfig,
  {
    plugins: { 'import-x': importX },
    settings: { 'import-x/resolver-next': [packageDirResolver] },
    rules: {
      'import-x/no-extraneous-dependencies': [
        'error',
        {
          devDependencies: ['**/__tests__/**', '**/*.config.{js,ts}', '**/vitest.shared.ts'],
          peerDependencies: true,
          optionalDependencies: false,
        },
      ],
    },
  },
  // content-seo and content-lambda test against content-indexnow without listing
  // it: release-please releases a package with every release of a devDependency.
  // The workspace symlink and the vitest alias resolve it.
  {
    files: ['packages/content-seo/**/__tests__/**', 'packages/content-lambda/**/__tests__/**'],
    rules: {
      'import-x/no-extraneous-dependencies': [
        'error',
        {
          devDependencies: true,
          peerDependencies: true,
          optionalDependencies: false,
          whitelist: ['@bates-solutions/content-indexnow'],
        },
      ],
    },
  },
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      '@typescript-eslint/prefer-optional-chain': 'error',
    },
  },
  // content-core, content-seo, the content-tiptap renderer and content-lambda's
  // source are pure logic shared by every runtime: no node:* or bare built-in
  // imports, no TipTap, and no Buffer or process globals. The first three load no
  // @types/node either, so a slip fails the type check too. content-lambda's tests
  // run against DynamoDB Local and read its endpoint from the environment.
  {
    files: [
      'packages/content-core/src/**/*.ts',
      'packages/content-seo/src/**/*.ts',
      'packages/content-tiptap/src/render/**/*.ts',
      'packages/content-lambda/src/**/*.ts',
    ],
    ignores: ['packages/content-lambda/src/**/__tests__/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: builtinModules.map((name) => ({ name, message: nodeBuiltinMessage })),
          patterns: [
            { regex: '^node:', message: nodeBuiltinMessage },
            { regex: '^@tiptap/', message: tiptapMessage },
            { regex: '/editor(/|$)', message: tiptapMessage },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'Buffer', message: 'Use Uint8Array and TextEncoder instead.' },
        { name: 'process', message: 'Take configuration as arguments, not from the environment.' },
      ],
    },
  }
);
