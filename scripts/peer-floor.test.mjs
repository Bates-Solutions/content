// Run with `npm run test:scripts` (node --test).
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { floorOf, floorPins } from './peer-floor.mjs';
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
