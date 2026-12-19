// Run with `npm run test:scripts` (node --test).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { plannedChanges, run } from './jsr-imports.mjs';
import {
  dependencyOrder,
  discoverPackages,
  readPackageJson,
  workspaceDependencies,
} from './packages.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'jsr-imports.mjs');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A repo with packages/<dir>/{package,jsr}.json. Each spec gives the package's
 * `dependencies` (npm names) and its jsr.json `imports`.
 */
function repo(specs) {
  const root = mkdtempSync(join(tmpdir(), 'jsr-imports-'));
  tempDirs.push(root);
  for (const [dir, spec] of Object.entries(specs)) {
    const path = join(root, 'packages', dir);
    mkdirSync(path, { recursive: true });
    const name = `@bates-solutions/${dir}`;
    writeFileSync(
      join(path, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', dependencies: spec.dependencies ?? {} })
    );
    const jsr = { name, version: '1.0.0', exports: './src/index.ts' };
    if (spec.imports !== undefined) jsr.imports = spec.imports;
    writeFileSync(join(path, 'jsr.json'), `${JSON.stringify(jsr, null, 2)}\n`);
  }
  return root;
}

const readJsr = (root, dir) =>
  JSON.parse(readFileSync(join(root, 'packages', dir, 'jsr.json'), 'utf8'));

describe('workspaceDependencies', () => {
  it('keeps only dependencies on other workspace packages, with their ranges', () => {
    const root = repo({
      core: { dependencies: { zod: '^4.0.0' } },
      lambda: { dependencies: { '@bates-solutions/core': '^0.2.0', zod: '^4.0.0' } },
    });
    const graph = workspaceDependencies(root);
    assert.deepEqual([...graph.get('core')], []);
    assert.deepEqual([...graph.get('lambda')], [['core', '^0.2.0']]);
  });

  it('ignores devDependencies and peerDependencies', () => {
    const root = repo({ core: {}, seo: {} });
    const pkgPath = join(root, 'packages', 'seo', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.devDependencies = { '@bates-solutions/core': '^1.0.0' };
    pkg.peerDependencies = { '@bates-solutions/core': '^1.0.0' };
    writeFileSync(pkgPath, JSON.stringify(pkg));
    assert.deepEqual([...workspaceDependencies(root).get('seo')], []);
  });
});

describe('dependencyOrder', () => {
  it('throws on a cycle', () => {
    const graph = new Map([
      ['a', new Map([['b', '^1']])],
      ['b', new Map([['a', '^1']])],
    ]);
    assert.throws(() => dependencyOrder(['a', 'b'], graph), /cycle: a -> b -> a/);
  });
});

describe('jsr-imports', () => {
  const twoPackages = () =>
    repo({
      core: { imports: { zod: 'npm:zod@^4.0.0' } },
      lambda: {
        dependencies: { '@bates-solutions/core': '^0.2.2', '@aws-sdk/lib-dynamodb': '^3.0.0' },
        imports: { '@aws-sdk/lib-dynamodb': 'npm:@aws-sdk/lib-dynamodb@^3.0.0' },
      },
    });

  it('adds a workspace import from the package.json range, keeping the others sorted', () => {
    const root = twoPackages();
    run([], { root });
    assert.deepEqual(readJsr(root, 'lambda').imports, {
      '@aws-sdk/lib-dynamodb': 'npm:@aws-sdk/lib-dynamodb@^3.0.0',
      '@bates-solutions/core': 'jsr:@bates-solutions/core@^0.2.2',
    });
    assert.deepEqual(readJsr(root, 'core').imports, { zod: 'npm:zod@^4.0.0' });
  });

  it('replaces a stale workspace import', () => {
    const root = repo({
      core: {},
      seo: {
        dependencies: { '@bates-solutions/core': '^0.3.0' },
        imports: { '@bates-solutions/core': 'jsr:@bates-solutions/core@^0.2.1' },
      },
    });
    run([], { root });
    assert.equal(
      readJsr(root, 'seo').imports['@bates-solutions/core'],
      'jsr:@bates-solutions/core@^0.3.0'
    );
  });

  it('creates imports for a package that had none', () => {
    const root = repo({ core: {}, seo: { dependencies: { '@bates-solutions/core': '^0.2.1' } } });
    run([], { root });
    assert.deepEqual(readJsr(root, 'seo').imports, {
      '@bates-solutions/core': 'jsr:@bates-solutions/core@^0.2.1',
    });
  });

  it('keeps every other jsr.json field and writes nothing when already in step', () => {
    const root = twoPackages();
    run([], { root });
    const before = readFileSync(join(root, 'packages', 'lambda', 'jsr.json'), 'utf8');
    assert.deepEqual(run([], { root }), []);
    assert.equal(readFileSync(join(root, 'packages', 'lambda', 'jsr.json'), 'utf8'), before);
    assert.equal(readJsr(root, 'lambda').exports, './src/index.ts');
  });

  it('reports but writes nothing with --check', () => {
    const root = twoPackages();
    const changes = run(['--check'], { root });
    assert.deepEqual(
      changes.map((c) => [c.package, c.entries]),
      [['lambda', [['@bates-solutions/core', 'jsr:@bates-solutions/core@^0.2.2']]]]
    );
    assert.equal(readJsr(root, 'lambda').imports['@bates-solutions/core'], undefined);
    assert.equal(plannedChanges(root).length, 1);
  });

  it('exits non-zero on an unknown flag', () => {
    const root = twoPackages();
    assert.throws(
      () => execFileSync('node', [SCRIPT, '--chek'], { cwd: root, stdio: 'pipe' }),
      (error) => error.status === 1 && /--chek/.test(String(error.stderr))
    );
  });
});

describe('the committed jsr.json files', () => {
  // Workspace imports are written at publish time from package.json; one committed
  // by hand would go stale on the next release (release-please doesn't update it).
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const graph = workspaceDependencies(root);
  const workspace = new Set(discoverPackages(root).map((pkg) => readPackageJson(root, pkg).name));
  for (const [pkg, deps] of graph) {
    it(`hold no workspace imports for ${pkg}`, () => {
      const imports = readJsr(root, pkg).imports ?? {};
      const names = Object.keys(imports).filter((name) => workspace.has(name));
      assert.deepEqual(names, [], `${pkg} depends on ${[...deps.keys()].join(', ') || 'none'}`);
    });
  }
});
