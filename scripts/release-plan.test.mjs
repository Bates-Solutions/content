// Run with `npm run test:scripts` (node --test).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isOnJsr,
  packagesFromPaths,
  parseCli,
  publishOrder,
  run,
  readRelease,
  releasePlan,
} from './release-plan.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'release-plan.mjs');

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/**
 * A repo with packages/<name>/{jsr,package}.json for each `{ name: version }`.
 * `deps` gives each package's workspace dependencies: `{ beta: { alpha: '^1.0.0' } }`.
 */
export function tempRepo(versions, npmVersions = {}, deps = {}) {
  const root = mkdtempSync(join(tmpdir(), 'release-plan-'));
  tempDirs.push(root);
  for (const [name, version] of Object.entries(versions)) {
    const dir = join(root, 'packages', name);
    mkdirSync(dir, { recursive: true });
    const jsrName = `@bates-solutions/${name}`;
    writeFileSync(join(dir, 'jsr.json'), JSON.stringify({ name: jsrName, version }));
    const dependencies = Object.fromEntries(
      Object.entries(deps[name] ?? {}).map(([dep, range]) => [`@bates-solutions/${dep}`, range])
    );
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: jsrName, version: npmVersions[name] ?? version, dependencies })
    );
  }
  return root;
}

/** A fetch stub answering from `{ '<jsr name>': [versions] | <status> }`. */
function jsrStub(registry) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const name = /^https:\/\/jsr\.io\/(.+)\/meta\.json$/.exec(url)[1];
    const entry = registry[name];
    if (entry === undefined) return { status: 404, json: async () => ({}) };
    if (typeof entry === 'number') return { status: entry, json: async () => ({}) };
    const versions = Object.fromEntries(entry.map((v) => [v, {}]));
    return { status: 200, json: async () => ({ versions }) };
  };
  return { fetchFn, calls };
}

describe('publishOrder', () => {
  it('sorts packages with no workspace dependencies', () => {
    const root = tempRepo({ alpha: '1.0.0', beta: '1.0.0', gamma: '1.0.0' });
    assert.deepEqual(publishOrder(root, ['beta', 'gamma', 'alpha']), ['alpha', 'beta', 'gamma']);
  });

  it('puts each package after the workspace packages it imports', () => {
    const root = tempRepo(
      { core: '0.2.1', dynamo: '0.6.2', lambda: '0.1.0', seo: '0.3.1' },
      {},
      {
        dynamo: { core: '^0.2.1' },
        lambda: { core: '^0.2.0', dynamo: '^0.6.1' },
        seo: { core: '^0.2.1' },
      }
    );
    assert.deepEqual(publishOrder(root, ['seo', 'lambda', 'dynamo', 'core']), [
      'core',
      'dynamo',
      'lambda',
      'seo',
    ]);
  });

  it('orders only the packages asked for', () => {
    const root = tempRepo({ core: '0.2.1', lambda: '0.1.0' }, {}, { lambda: { core: '^0.2.0' } });
    assert.deepEqual(publishOrder(root, ['lambda']), ['lambda']);
  });
});

describe('packagesFromPaths', () => {
  it('maps release-please paths to package names', () => {
    assert.deepEqual(packagesFromPaths('["packages/alpha","packages/beta/"]'), ['alpha', 'beta']);
  });

  it('treats empty output as nothing released', () => {
    assert.deepEqual(packagesFromPaths(''), []);
    assert.deepEqual(packagesFromPaths('[]'), []);
    assert.deepEqual(packagesFromPaths(undefined), []);
  });

  it('rejects a path that is not a package', () => {
    assert.throws(() => packagesFromPaths('["."]'), /not a package/);
    assert.throws(() => packagesFromPaths('["packages/alpha/src"]'), /not a package/);
  });

  it('rejects output that is not an array', () => {
    assert.throws(() => packagesFromPaths('{"packages/alpha":true}'), /JSON array/);
  });
});

describe('readRelease', () => {
  it('reads the jsr name and version', () => {
    const root = tempRepo({ alpha: '1.1.1' });
    assert.deepEqual(readRelease(root, 'alpha'), {
      package: 'alpha',
      name: '@bates-solutions/alpha',
      version: '1.1.1',
    });
  });

  it('fails when jsr.json and package.json disagree', () => {
    const root = tempRepo({ alpha: '1.1.1' }, { alpha: '1.1.0' });
    assert.throws(
      () => readRelease(root, 'alpha'),
      /jsr\.json is 1\.1\.1 but package\.json is 1\.1\.0/
    );
  });

  it('fails for a package without jsr.json', () => {
    const root = tempRepo({});
    assert.throws(() => readRelease(root, 'alpha'), /has no jsr\.json/);
  });
});

describe('isOnJsr', () => {
  it('is true for a published version', async () => {
    const { fetchFn } = jsrStub({ '@bates-solutions/alpha': ['1.1.0'] });
    assert.equal(await isOnJsr('@bates-solutions/alpha', '1.1.0', fetchFn), true);
  });

  it('is false for a new version or a new package', async () => {
    const { fetchFn } = jsrStub({ '@bates-solutions/alpha': ['1.1.0'] });
    assert.equal(await isOnJsr('@bates-solutions/alpha', '1.1.1', fetchFn), false);
    assert.equal(await isOnJsr('@bates-solutions/gamma', '0.1.0', fetchFn), false);
  });

  it('fails on any other status rather than guessing', async () => {
    const { fetchFn } = jsrStub({ '@bates-solutions/alpha': 503 });
    await assert.rejects(isOnJsr('@bates-solutions/alpha', '1.1.1', fetchFn), /answered 503/);
  });
});

describe('releasePlan', () => {
  it('lists unpublished releases in publish order and skips published ones', async () => {
    const root = tempRepo({ alpha: '1.1.1', beta: '1.0.3', gamma: '0.1.0' });
    const { fetchFn } = jsrStub({
      '@bates-solutions/alpha': ['1.1.0'],
      '@bates-solutions/beta': ['1.0.3'],
    });
    const plan = await releasePlan(root, ['beta', 'alpha', 'gamma'], { fetchFn });
    assert.deepEqual(
      plan.map((r) => `${r.package}@${r.version}`),
      ['alpha@1.1.1', 'gamma@0.1.0']
    );
  });

  it('publishes a dependency before its dependents whatever order release-please gives', async () => {
    const root = tempRepo({ core: '0.2.2', lambda: '0.1.1' }, {}, { lambda: { core: '^0.2.2' } });
    const plan = await releasePlan(root, ['lambda', 'core'], { fetchFn: jsrStub({}).fetchFn });
    assert.deepEqual(
      plan.map((r) => r.package),
      ['core', 'lambda']
    );
  });

  it('checks each package once', async () => {
    const root = tempRepo({ alpha: '1.1.1' });
    const { fetchFn, calls } = jsrStub({});
    await releasePlan(root, ['alpha', 'alpha'], { fetchFn });
    assert.equal(calls.length, 1);
  });
});

/** Runs git in `root` with a fixed identity and no user config. */
function runGit(root, args) {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

/** tempRepo(versions) as a git repo with one commit. */
function gitRepo(versions) {
  const root = tempRepo(versions);
  runGit(root, ['init', '-q']);
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-q', '-m', 'release']);
  return root;
}

describe('releasePlan with requireTags', () => {
  const unpublished = () => jsrStub({}).fetchFn;

  it('passes when the tag is at HEAD', async () => {
    const root = gitRepo({ alpha: '1.1.1' });
    runGit(root, ['tag', 'alpha-v1.1.1']);
    const plan = await releasePlan(root, ['alpha'], { fetchFn: unpublished(), requireTags: true });
    assert.deepEqual(
      plan.map((r) => r.package),
      ['alpha']
    );
  });

  it('accepts an annotated tag', async () => {
    const root = gitRepo({ alpha: '1.1.1' });
    runGit(root, ['tag', '-a', '-m', 'v', 'alpha-v1.1.1']);
    const plan = await releasePlan(root, ['alpha'], { fetchFn: unpublished(), requireTags: true });
    assert.equal(plan.length, 1);
  });

  it('fails when the tag is missing', async () => {
    const root = gitRepo({ alpha: '1.1.1' });
    await assert.rejects(
      releasePlan(root, ['alpha'], { fetchFn: unpublished(), requireTags: true }),
      /alpha-v1\.1\.1 does not exist/
    );
  });

  it('fails when the tag is at another commit', async () => {
    const root = gitRepo({ alpha: '1.1.1' });
    runGit(root, ['tag', 'alpha-v1.1.1']);
    runGit(root, ['commit', '-q', '--allow-empty', '-m', 'later']);
    await assert.rejects(
      releasePlan(root, ['alpha'], { fetchFn: unpublished(), requireTags: true }),
      /alpha-v1\.1\.1 is at [0-9a-f]+, not HEAD [0-9a-f]+: run the release workflow from the tag/
    );
  });

  it('does not need a tag for a version already on JSR', async () => {
    const root = gitRepo({ alpha: '1.1.0' });
    const { fetchFn } = jsrStub({ '@bates-solutions/alpha': ['1.1.0'] });
    assert.deepEqual(await releasePlan(root, ['alpha'], { fetchFn, requireTags: true }), []);
  });

  it('is wired to the --require-tags flag', async () => {
    const root = gitRepo({ alpha: '1.1.1' });
    const fetchFn = unpublished();
    await assert.rejects(
      run(['--paths', '["packages/alpha"]', '--require-tags'], { root, fetchFn }),
      /alpha-v1\.1\.1 does not exist/
    );
    const plan = await run(['--paths', '["packages/alpha"]'], { root, fetchFn });
    assert.equal(plan.length, 1);
  });

  it('with --all, picks up every version tagged at HEAD and missing from JSR', async () => {
    const root = gitRepo({ alpha: '1.1.1', beta: '1.0.4', delta: '2.5.0' });
    runGit(root, ['tag', 'alpha-v1.1.1']);
    runGit(root, ['tag', 'beta-v1.0.4']);
    const { fetchFn } = jsrStub({ '@bates-solutions/delta': ['2.5.0'] });
    const plan = await run(['--all', '--require-tags'], { root, fetchFn });
    assert.deepEqual(
      plan.map((r) => r.package),
      ['alpha', 'beta']
    );
  });

  it('ignores tags without requireTags', async () => {
    const root = tempRepo({ alpha: '1.1.1' });
    const plan = await releasePlan(root, ['alpha'], { fetchFn: unpublished() });
    assert.equal(plan.length, 1);
  });
});

describe('parseCli', () => {
  it('reads --paths and --require-tags', () => {
    assert.deepEqual(parseCli(['--paths', '["packages/alpha"]', '--require-tags']), {
      all: false,
      paths: '["packages/alpha"]',
      requireTags: true,
    });
  });

  it('reads --all, with tags off by default', () => {
    assert.deepEqual(parseCli(['--all']), { all: true, paths: undefined, requireTags: false });
  });

  it('rejects unknown flags and stray arguments', () => {
    assert.throws(() => parseCli(['--all', '--require-tag']), /require-tag/);
    assert.throws(() => parseCli(['--all', 'alpha']), /alpha/);
  });

  it('wants exactly one of --paths and --all', () => {
    assert.throws(() => parseCli([]), /exactly one of/);
    assert.throws(() => parseCli(['--all', '--paths', '[]']), /exactly one of/);
  });
});

describe('CLI', () => {
  it('prints [] for an empty release without touching the network', () => {
    const root = tempRepo({ alpha: '1.1.0' });
    const out = execFileSync('node', [SCRIPT, '--paths', '[]'], { cwd: root, encoding: 'utf8' });
    assert.equal(out, '[]\n');
  });

  it('exits non-zero on a misspelt flag instead of ignoring it', () => {
    const root = tempRepo({});
    assert.throws(
      () =>
        execFileSync('node', [SCRIPT, '--paths', '[]', '--require-tag'], {
          cwd: root,
          stdio: 'pipe',
        }),
      (error) => error.status === 1 && /--require-tag/.test(String(error.stderr))
    );
  });

  it('exits non-zero without --paths or --all', () => {
    const root = tempRepo({});
    assert.throws(
      () => execFileSync('node', [SCRIPT], { cwd: root, stdio: 'pipe' }),
      (error) => error.status === 1 && /--paths <json> or --all/.test(String(error.stderr))
    );
  });
});

describe('the committed versions', () => {
  // A re-import that resolves a package.json conflict can drop the source's version;
  // releasePlan would then refuse the package at release time.
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const manifest = JSON.parse(readFileSync(join(root, '.release-please-manifest.json'), 'utf8'));
  const config = JSON.parse(readFileSync(join(root, 'release-please-config.json'), 'utf8'));
  const dirs = readdirSync(join(root, 'packages')).map((pkg) => `packages/${pkg}`);

  it('cover every package in the release-please config and manifest', () => {
    // A package missing from either is never released, and nothing else says so.
    // terraform/content-table is the one entry outside packages/, released as a tag.
    const inPackages = (keys) => keys.filter((key) => key.startsWith('packages/')).sort();
    assert.deepEqual(inPackages(Object.keys(config.packages)), [...dirs].sort());
    assert.deepEqual(inPackages(Object.keys(manifest)), [...dirs].sort());
  });

  it('release the Terraform module as a tag only', () => {
    const others = Object.keys(config.packages).filter((key) => !key.startsWith('packages/'));
    assert.deepEqual(others, ['terraform/content-table']);
    assert.equal(config.packages['terraform/content-table']['release-type'], 'simple');
  });

  for (const pkg of readdirSync(join(root, 'packages'))) {
    it(`agree for ${pkg} in package.json, jsr.json and the manifest`, () => {
      const { version } = readRelease(root, pkg);
      assert.equal(version, manifest[`packages/${pkg}`]);
    });
  }
});
