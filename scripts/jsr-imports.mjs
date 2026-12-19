#!/usr/bin/env node
// Writes each package's jsr.json `imports` entries for the other workspace
// packages it depends on, from package.json:
//
//   "@bates-solutions/content-core": "^0.2.1"          (package.json dependencies)
//   "@bates-solutions/content-core": "jsr:@bates-solutions/content-core@^0.2.1"   (jsr.json imports)
//
//   node scripts/jsr-imports.mjs            write them into every packages/*/jsr.json
//   node scripts/jsr-imports.mjs --check    print what would change; write nothing
//
// The committed jsr.json files hold no workspace imports: package.json is the
// one source, and release-please's node-workspace plugin keeps it current when a
// dependency releases. The release and CI workflows run this before `jsr
// publish` (and its dry run), on a throwaway checkout, so a publish always
// records the ranges package.json declares. Without it, JSR would read a
// workspace dependency from package.json as an npm package, which these are not.
//
// Node built-ins only: the publish job runs it while holding the OIDC token.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { discoverPackages, readPackageJson, workspaceDependencies } from './packages.mjs';

/** The jsr.json of packages/<pkg> with its workspace imports set from package.json. */
export function withWorkspaceImports(root, pkg, graph) {
  const path = join(root, 'packages', pkg, 'jsr.json');
  const jsr = JSON.parse(readFileSync(path, 'utf8'));
  const imports = { ...(jsr.imports ?? {}) };
  for (const [dep, range] of graph.get(pkg) ?? []) {
    const name = readPackageJson(root, dep).name;
    imports[name] = `jsr:${name}@${range}`;
  }
  const keys = Object.keys(imports).sort();
  const next = { ...jsr };
  if (keys.length > 0) next.imports = Object.fromEntries(keys.map((key) => [key, imports[key]]));
  return { path, before: jsr, after: next };
}

/** Each package whose jsr.json changes, with the entries that change. */
export function plannedChanges(root, packages = discoverPackages(root)) {
  const graph = workspaceDependencies(root, packages);
  const changes = [];
  for (const pkg of packages) {
    const { path, before, after } = withWorkspaceImports(root, pkg, graph);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const entries = Object.entries(after.imports ?? {}).filter(
      ([name, value]) => before.imports?.[name] !== value
    );
    changes.push({ package: pkg, path, after, entries });
  }
  return changes;
}

/** The CLI, minus process I/O. Returns the changes, written unless `--check`. */
export function run(argv, { root = process.cwd() } = {}) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: { check: { type: 'boolean', default: false } },
  });
  const changes = plannedChanges(root);
  if (!values.check) {
    for (const change of changes) {
      writeFileSync(change.path, `${JSON.stringify(change.after, null, 2)}\n`);
    }
  }
  return changes;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const check = process.argv.includes('--check');
    for (const change of run(process.argv.slice(2))) {
      for (const [name, value] of change.entries) {
        console.error(`packages/${change.package}/jsr.json: ${name} -> ${value}`);
      }
    }
    if (check) console.error('Checked only; nothing written.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
