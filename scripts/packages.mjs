import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The directory names under packages/ that hold a package.json, sorted. */
export function discoverPackages(root) {
  const dir = join(root, 'packages');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'package.json')))
    .map((entry) => entry.name)
    .sort();
}

/** The parsed package.json of packages/<pkg>. */
export function readPackageJson(root, pkg) {
  return JSON.parse(readFileSync(join(root, 'packages', pkg, 'package.json'), 'utf8'));
}

/**
 * Each workspace package's runtime dependencies on other workspace packages, as
 * `Map<dir, Map<dir, range>>`: `content-lambda` depends on `content-core` at
 * `^0.2.0`, and so on. Read from package.json `dependencies`, which
 * release-please's node-workspace plugin keeps current.
 */
export function workspaceDependencies(root, packages = discoverPackages(root)) {
  const dirByName = new Map(packages.map((pkg) => [readPackageJson(root, pkg).name, pkg]));
  const graph = new Map();
  for (const pkg of packages) {
    const deps = new Map();
    for (const [name, range] of Object.entries(readPackageJson(root, pkg).dependencies ?? {})) {
      const dir = dirByName.get(name);
      if (dir !== undefined) deps.set(dir, range);
    }
    graph.set(pkg, deps);
  }
  return graph;
}

/**
 * `packages` ordered so each comes after the workspace packages it depends on,
 * alphabetical otherwise. Throws on a cycle, which would leave no safe order.
 */
export function dependencyOrder(packages, graph) {
  const wanted = [...new Set(packages)].sort();
  const order = [];
  const state = new Map(); // dir -> 'visiting' | 'done'
  const visit = (pkg, path) => {
    if (state.get(pkg) === 'done') return;
    if (state.get(pkg) === 'visiting') {
      throw new Error(`Workspace dependency cycle: ${[...path, pkg].join(' -> ')}`);
    }
    state.set(pkg, 'visiting');
    for (const dep of [...(graph.get(pkg)?.keys() ?? [])].sort()) visit(dep, [...path, pkg]);
    state.set(pkg, 'done');
    order.push(pkg);
  };
  for (const pkg of wanted) visit(pkg, []);
  return order.filter((pkg) => wanted.includes(pkg));
}
