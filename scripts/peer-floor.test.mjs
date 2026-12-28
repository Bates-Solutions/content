// Run with `npm run test:scripts` (node --test).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { floorOf, floorPins, installedPackages, offFloor } from './peer-floor.mjs';
import { readPackageJson } from './packages.mjs';

describe('floorOf', () => {
  for (const range of ['^3.32.3', '~3.32.3', '>=3.32.3', '>= 3.32.3', '3.32.3', ' ^3.32.3 ']) {
    it(`takes 3.32.3 from "${range}"`, () => {
      assert.equal(floorOf(range), '3.32.3');
    });
  }

  for (const range of ['^3 || ^4', '<4.0.0', '*', 'latest', '^3.32', '3.x']) {
    it(`refuses "${range}"`, () => {
      assert.throws(() => floorOf(range), /Can't take the floor/);
    });
  }
});

describe('floorPins', () => {
  it('pins each peer at its floor', () => {
    const pins = floorPins({ peerDependencies: { zod: '^4.1.0', '@a/core': '^1.2.3' } });
    assert.deepEqual(Object.fromEntries(pins), { zod: '4.1.0', '@a/core': '1.2.3' });
  });

  it("pins a dev dependency in a peer's scope to that scope's floor", () => {
    const pins = floorPins({
      peerDependencies: { '@a/core': '^1.2.3', '@a/pm': '^1.2.3' },
      devDependencies: {
        '@a/core': '^1.5.0',
        '@a/html': '^1.5.0',
        '@b/other': '^2.0.0',
        vitest: '^5.0.0',
      },
    });
    assert.deepEqual(Object.fromEntries(pins), {
      '@a/core': '1.2.3',
      '@a/pm': '1.2.3',
      '@a/html': '1.2.3',
    });
  });

  it("leaves a dev dependency alone when its scope's peers have different floors", () => {
    const pins = floorPins({
      peerDependencies: { '@a/core': '^1.2.3', '@a/pm': '^1.0.0' },
      devDependencies: { '@a/html': '^1.5.0' },
    });
    assert.equal(pins.has('@a/html'), false);
  });

  it('gives nothing for a package with no peers', () => {
    assert.equal(floorPins({ devDependencies: { '@a/html': '^1.5.0' } }).size, 0);
  });

  it('pins every @tiptap package content-tiptap uses to one version', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const pins = floorPins(readPackageJson(root, 'content-tiptap'));
    assert.ok(pins.has('@tiptap/extension-table'));
    assert.ok(pins.has('@tiptap/html'));
    assert.equal(new Set(pins.values()).size, 1);
  });
});

describe('offFloor', () => {
  const pins = new Map([
    ['@a/core', '1.2.3'],
    ['@a/pm', '1.2.3'],
    ['zod', '4.1.0'],
  ]);
  const at = (name, version) => ({ name, version, path: `node_modules/${name}` });

  it('passes a tree with every pin and scope at the floor', () => {
    assert.deepEqual(
      offFloor([at('@a/core', '1.2.3'), at('@a/bold', '1.2.3'), at('zod', '4.1.0')], pins),
      []
    );
  });

  it('flags a pinned package at another version', () => {
    assert.deepEqual(offFloor([at('zod', '4.3.0')], pins), [at('zod', '4.3.0')]);
  });

  it('flags an unpinned package of a pinned scope, such as a transitive extension', () => {
    assert.deepEqual(offFloor([at('@a/bold', '1.5.0')], pins), [at('@a/bold', '1.5.0')]);
  });

  it('ignores packages outside the pinned scopes', () => {
    assert.deepEqual(offFloor([at('@b/other', '9.0.0'), at('vitest', '5.0.0')], pins), []);
  });
});

describe('installedPackages', () => {
  const dirs = [];
  after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('finds scoped, unscoped and nested copies', () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-floor-'));
    dirs.push(root);
    const add = (path, name, version) => {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, 'package.json'), JSON.stringify({ name, version }));
    };
    add('node_modules/@a/core', '@a/core', '1.2.3');
    add('node_modules/zod', 'zod', '4.1.0');
    add('node_modules/@a/kit/node_modules/@a/bold', '@a/bold', '1.5.0');
    add('node_modules/@a/kit', '@a/kit', '1.2.3');
    const found = installedPackages(root)
      .map(({ name, version }) => `${name}@${version}`)
      .sort();
    assert.deepEqual(found, ['@a/bold@1.5.0', '@a/core@1.2.3', '@a/kit@1.2.3', 'zod@4.1.0']);
  });
});
