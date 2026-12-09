import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type SitemapEntry, diffSitemaps, parseSitemap } from './sitemap.js';
import {
  DEFAULT_DEADLINE_MS,
  DEFAULT_TIMEOUT_MS,
  type IndexNowConfig,
  submitUrls,
  urlsToSend,
} from './submit.js';
import { within } from './timeout.js';

const USAGE =
  () => `Usage: content-indexnow --host <host> (--sitemap <new> [--previous <deployed>] | --urls <file|->)

Submits changed URLs to IndexNow. With --sitemap, diffs the new sitemap against
the previously deployed one (a path or URL; missing means first deploy) and
submits added, changed and removed URLs. With --urls, submits one URL per line.

Options:
  --host <host>            Site host; only URLs on it are sent (required)
  --key <key>              IndexNow key (default: INDEXNOW_KEY)
  --key-location <url>     Key file URL, if not https://<host>/<key>.txt
  --sitemap <path|url>     New sitemap.xml or sitemap index
  --previous <path|url>    Deployed sitemap to diff against
  --urls <file|->          URL list instead of a sitemap diff
  --noop                   Print what would be sent, send nothing (dev, staging;
                           also INDEXNOW_NOOP=1)
  --strict                 Exit 1 when a submission fails (default: exit 0,
                           so a search engine outage never fails a deploy)
  --timeout <ms>           Longest wait for one request, sitemap downloads
                           included (default ${String(DEFAULT_TIMEOUT_MS)})
  --deadline <ms>          Longest the whole submission may take, retries
                           included (default ${String(DEFAULT_DEADLINE_MS)})
  --endpoint <url>         Override the IndexNow endpoint
  -h, --help               Show this help

Exit codes: 0 done (even if a submission failed), 1 a submission failed with
--strict, 2 a usage error.`;

export interface Io {
  argv: string[];
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (file: string) => Promise<string>;
  out: (line: string) => void;
}

/**
 * Runs the CLI with the real process, file system and network, and returns the
 * exit code. JSR packages can't install a command, so a site's CI calls this
 * from a two-line script:
 *
 * ```js
 * import { run } from '@bates-solutions/content-indexnow/cli';
 * process.exitCode = await run(process.argv.slice(2));
 * ```
 */
export function run(argv: string[]): Promise<number> {
  return main({
    argv,
    env: process.env,
    fetch,
    readFile: (file) => readFile(file, 'utf8'),
    out: (line) => {
      console.log(line);
    },
  });
}

/** Runs the CLI against injected I/O and returns its exit code. */
export async function main(io: Io): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: io.argv,
      options: {
        host: { type: 'string' },
        key: { type: 'string' },
        'key-location': { type: 'string' },
        sitemap: { type: 'string' },
        previous: { type: 'string' },
        urls: { type: 'string' },
        noop: { type: 'boolean' },
        strict: { type: 'boolean' },
        endpoint: { type: 'string' },
        timeout: { type: 'string' },
        deadline: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (error) {
    io.out(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE()}`);
    return 2;
  }
  if (values.help) {
    io.out(USAGE());
    return 0;
  }

  const key = values.key ?? io.env['INDEXNOW_KEY'];
  if (
    values.host === undefined ||
    key === undefined ||
    (values.sitemap ?? values.urls) === undefined
  ) {
    io.out(`--host, a key and one of --sitemap or --urls are required\n\n${USAGE()}`);
    return 2;
  }
  if (values.sitemap !== undefined && values.urls !== undefined) {
    io.out(`Use --sitemap or --urls, not both\n\n${USAGE()}`);
    return 2;
  }
  const timeoutMs = milliseconds(values.timeout, DEFAULT_TIMEOUT_MS);
  const deadlineMs = milliseconds(values.deadline, DEFAULT_DEADLINE_MS);
  if (timeoutMs === undefined || deadlineMs === undefined) {
    io.out(`--timeout and --deadline take a whole number of milliseconds above 0\n\n${USAGE()}`);
    return 2;
  }

  let urls: string[];
  try {
    urls =
      values.urls === undefined
        ? await sitemapChanges(io, values.sitemap ?? '', values.previous, timeoutMs)
        : (values.urls === '-' ? await readStdin() : await io.readFile(values.urls))
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line !== '' && !line.startsWith('#'));
  } catch (error) {
    io.out(`Could not read input: ${error instanceof Error ? error.message : String(error)}`);
    return values.strict ? 1 : 0;
  }

  const noop = values.noop === true || io.env['INDEXNOW_NOOP'] === '1';
  if (urls.length === 0) {
    io.out('IndexNow: no changed URLs');
    return 0;
  }
  if (noop) {
    // The same filter submitUrls applies, so the count matches a real run.
    const toSend = urlsToSend(values.host, urls);
    const skipped = urls.length - toSend.length;
    io.out(
      `IndexNow no-op: would submit ${String(toSend.length)} URL(s) for ${values.host}` +
        (skipped > 0 ? ` (${String(skipped)} skipped: off host or repeated)` : '')
    );
    for (const url of toSend) io.out(`  ${url}`);
    return 0;
  }

  const config: IndexNowConfig = {
    key,
    host: values.host,
    keyLocation: values['key-location'],
    endpoint: values.endpoint,
    timeoutMs,
    deadlineMs,
    fetch: io.fetch,
    log: io.out,
  };
  const result = await submitUrls(config, urls);
  io.out(
    `IndexNow: ${String(result.submitted)} submitted, ${String(result.failed)} failed, ${String(result.skipped)} skipped`
  );
  return values.strict && result.failed > 0 ? 1 : 0;
}

/** A positive whole number of ms, `fallback` when absent, undefined when invalid. */
function milliseconds(value: string | undefined, fallback: number): number | undefined {
  if (value === undefined) return fallback;
  return /^[1-9][0-9]{0,8}$/.test(value) ? Number(value) : undefined;
}

async function sitemapChanges(
  io: Io,
  next: string,
  previous: string | undefined,
  timeoutMs: number
): Promise<string[]> {
  const after = await loadSitemap(io, next, timeoutMs);
  let before: SitemapEntry[] = [];
  if (previous !== undefined) {
    try {
      before = await loadSitemap(io, previous, timeoutMs);
    } catch (error) {
      io.out(
        `IndexNow: no previous sitemap (${error instanceof Error ? error.message : String(error)}); treating every URL as new`
      );
    }
  }
  const diff = diffSitemaps(before, after);
  io.out(
    `IndexNow: ${String(diff.added.length)} added, ${String(diff.changed.length)} changed, ${String(diff.removed.length)} removed`
  );
  return [...diff.added, ...diff.changed, ...diff.removed];
}

/**
 * Loads a sitemap, following a sitemap index one level. A remote index's
 * children are fetched; a local index's children are read from beside it by
 * file name, since the new build isn't deployed yet.
 */
async function loadSitemap(io: Io, source: string, timeoutMs: number): Promise<SitemapEntry[]> {
  const parsed = parseSitemap(await load(io, source, timeoutMs));
  const entries = [...parsed.urls];
  for (const child of parsed.sitemaps) {
    const childSource = isUrl(source)
      ? child
      : path.join(path.dirname(source), path.basename(new URL(child).pathname));
    entries.push(...parseSitemap(await load(io, childSource, timeoutMs)).urls);
  }
  return entries;
}

/** Reads a file, or downloads a URL within `timeoutMs` (body included). */
async function load(io: Io, source: string, timeoutMs: number): Promise<string> {
  if (!isUrl(source)) return io.readFile(source);
  return within(timeoutMs, async (signal) => {
    const response = await io.fetch(source, { signal });
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
    return response.text();
  }).catch((error: unknown) => {
    throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function isUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Uint8Array);
  return Buffer.concat(chunks).toString('utf8');
}
