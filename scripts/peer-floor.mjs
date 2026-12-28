// Installs a package's peer dependencies at the lowest versions its ranges
// accept, so CI can test the floor hosts are promised, not only the newest
// release the lockfile has.
//
//   node scripts/peer-floor.mjs content-tiptap           install, then check
//   node scripts/peer-floor.mjs content-tiptap --print   only print the pins
//
// The install is --no-save: package.json and the lockfile stay as they are.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readPackageJson } from './packages.mjs';

/**
 * The lowest version a range accepts: `^3.32.3`, `~3.32.3`, `>=3.32.3` and a
 * bare `3.32.3` all give `3.32.3`. Throws on any other range (`||`, `<`, `*`, a
 * tag), which this script can't take a floor of.
 */
export function floorOf(range) {
  const match = /^(?:\^|~|>=\s*)?(\d+\.\d+\.\d+)$/.exec(range.trim());
  if (match === null) throw new Error(`Can't take the floor of the range "${range}"`);
  return match[1];
}

/** The npm scope of a package name: `@tiptap` for `@tiptap/core`, undefined for `zod`. */
function scopeOf(name) {
  return name.startsWith('@') ? name.split('/')[0] : undefined;
}

/**
 * The exact versions to install, as `Map<name, version>`: each peer
 * dependency at its floor. A dev dependency in a peer's scope (such as
 * `@tiptap/html`) is pinned to that scope's floor too, when all of the scope's
 * peers share one floor, since such packages release together and mixing
 * versions would install two copies of their core.
 */
export function floorPins(packageJson) {
  const pins = new Map();
  const floors = new Map(); // scope -> Set of floors
  for (const [name, range] of Object.entries(packageJson.peerDependencies ?? {})) {
    const floor = floorOf(range);
    pins.set(name, floor);
    const scope = scopeOf(name);
    if (scope !== undefined) floors.set(scope, (floors.get(scope) ?? new Set()).add(floor));
  }
  for (const name of Object.keys(packageJson.devDependencies ?? {})) {
    const scope = scopeOf(name);
    const scoped = scope === undefined ? undefined : floors.get(scope);
    if (!pins.has(name) && scoped?.size === 1) pins.set(name, [...scoped][0]);
  }
  return pins;
}

/**
 * The version of `name` that Node finds from packages/<pkg>: the package's own
 * node_modules first, then the workspace root's. Read from disk rather than
 * resolved, as a package's `exports` may not expose its package.json.
 */
function installedVersion(root, pkg, name) {
  for (const dir of [join(root, 'packages', pkg), root]) {
    const file = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')).version;
  }
  return 'nothing';
}

/**
 * Every package installed under `dir`'s node_modules, at any depth, as
 * `{ name, version, path }`. Symlinks (the workspace packages) are skipped:
 * their own node_modules are walked from packages/ instead.
 */
export function installedPackages(dir) {
  const found = [];
  const walk = (base) => {
    const modules = join(base, 'node_modules');
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const dirs = entry.name.startsWith('@')
        ? readdirSync(join(modules, entry.name), { withFileTypes: true })
            .filter((inner) => inner.isDirectory())
            .map((inner) => join(modules, entry.name, inner.name))
        : [join(modules, entry.name)];
      for (const path of dirs) {
        const file = join(path, 'package.json');
        if (!existsSync(file)) continue;
        const { name, version } = JSON.parse(readFileSync(file, 'utf8'));
        found.push({ name, version, path });
        walk(path);
      }
    }
  };
  walk(dir);
  return found;
}

/**
 * The installed packages that break the floor: a pinned package at another
 * version, or, in a scope whose pins share one version, any package of that
 * scope at another version (such as a `@tiptap` extension that starter-kit
 * pulls in), wherever it sits in node_modules.
 */
export function offFloor(installed, pins) {
  const scopes = new Map(); // scope -> Set of pinned versions
  for (const [name, version] of pins) {
    const scope = scopeOf(name);
    if (scope !== undefined) scopes.set(scope, (scopes.get(scope) ?? new Set()).add(version));
  }
  return installed.filter(({ name, version }) => {
    if (pins.has(name)) return version !== pins.get(name);
    const scoped = scopes.get(scopeOf(name));
    return scoped?.size === 1 && !scoped.has(version);
  });
}

export function run(args, root = join(dirname(fileURLToPath(import.meta.url)), '..')) {
  const [pkg] = args.filter((arg) => !arg.startsWith('--'));
  if (pkg === undefined)
    throw new Error('Usage: node scripts/peer-floor.mjs <package dir> [--print]');
  const pins = floorPins(readPackageJson(root, pkg));
  if (pins.size === 0) throw new Error(`packages/${pkg} has no peer dependencies`);
  const specs = [...pins].map(([name, version]) => `${name}@${version}`);
  console.log(specs.join('\n'));
  if (args.includes('--print')) return;

  execFileSync('npm', ['install', '--no-save', '-w', `packages/${pkg}`, ...specs], {
    cwd: root,
    stdio: 'inherit',
  });
  // npm can keep a newer copy where something else asks for it: check what
  // Node resolves, then every copy anywhere in node_modules.
  const wrong = [...pins]
    .map(([name, version]) => [name, version, installedVersion(root, pkg, name)])
    .filter(([, version, installed]) => installed !== version)
    .map(([name, version, installed]) => `${name}: wanted ${version}, got ${installed}`);
  const trees = [
    root,
    ...readdirSync(join(root, 'packages')).map((dir) => join(root, 'packages', dir)),
  ];
  for (const { name, version, path } of offFloor(trees.flatMap(installedPackages), pins)) {
    wrong.push(`${name}@${version} at ${path} is off the floor`);
  }
  if (wrong.length > 0) throw new Error(wrong.join('\n'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    run(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
