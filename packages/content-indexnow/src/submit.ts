import { positiveOr, within } from './timeout.js';

/** The shared IndexNow endpoint; it forwards to every participating engine. */
export const DEFAULT_ENDPOINT = 'https://api.indexnow.org/indexnow';

/** Most URLs the protocol accepts in one POST. */
export const MAX_URLS_PER_REQUEST = 10_000;

/** Default for {@link IndexNowConfig.timeoutMs}. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Default for {@link IndexNowConfig.deadlineMs}. */
export const DEFAULT_DEADLINE_MS = 30_000;

const KEY_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;

export interface IndexNowConfig {
  /** The site's key, also served at `keyLocation` (or `https://<host>/<key>.txt`). */
  key: string;
  /** The site's host name, such as `www.example.com`. Only URLs on it are sent. */
  host: string;
  /** Full URL of the key file, when it isn't at `https://<host>/<key>.txt`. */
  keyLocation?: string | undefined;
  /** False sends nothing (dev and staging); submit then reports every URL as skipped. */
  enabled?: boolean | undefined;
  endpoint?: string | undefined;
  /** Retries after the first try, for network errors, 429 and 5xx. Default 3. */
  retries?: number | undefined;
  /** Delay before the first retry, doubled each time. Default 1000 ms. */
  retryDelayMs?: number | undefined;
  /**
   * Longest wait for one request, in ms. A request that runs over is aborted
   * and retried like a network error. Default {@link DEFAULT_TIMEOUT_MS}.
   */
  timeoutMs?: number | undefined;
  /**
   * Longest the whole submission may take, in ms: every batch, retry and
   * backoff. No request outlives it and no retry starts that can't finish
   * before it; URLs not accepted by then count as failed. Default
   * {@link DEFAULT_DEADLINE_MS}. Size it under the caller's own limit, such as
   * a Lambda timeout.
   */
  deadlineMs?: number | undefined;
  /** Injected for tests and for runtimes without a global fetch. */
  fetch?: typeof fetch | undefined;
  /** Injected for tests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  /** Injected for tests: the clock the deadline is measured on. */
  now?: (() => number) | undefined;
  /** Receives one line per notable event. Default: none. */
  log?: ((message: string) => void) | undefined;
}

export interface BatchResult {
  urls: number;
  ok: boolean;
  /** HTTP status of the last attempt; undefined after a network error. */
  status?: number | undefined;
  attempts: number;
  error?: string | undefined;
}

export interface SubmitResult {
  /** URLs the endpoint accepted (200 or 202). */
  submitted: number;
  /** URLs in batches that failed after retries. */
  failed: number;
  /** URLs not sent: disabled, on another host, not https/http, or duplicates. */
  skipped: number;
  batches: BatchResult[];
}

/**
 * Sends URLs to IndexNow, in batches of {@link MAX_URLS_PER_REQUEST}, retrying
 * network errors, timeouts, 429 and 5xx with exponential backoff (honouring
 * Retry-After), all within {@link IndexNowConfig.deadlineMs}.
 *
 * Never throws and never rejects: it runs in publish paths, where a search
 * engine being down must not fail the publish. Check the result instead.
 */
export async function submitUrls(
  config: IndexNowConfig,
  urls: Iterable<string>
): Promise<SubmitResult> {
  const log = config.log ?? (() => undefined);
  try {
    const now = config.now ?? Date.now;
    const deadlineMs = positiveOr(config.deadlineMs, DEFAULT_DEADLINE_MS);
    const limits: Limits = {
      now,
      deadline: now() + deadlineMs,
      deadlineMs,
      timeoutMs: positiveOr(config.timeoutMs, DEFAULT_TIMEOUT_MS),
    };
    const all = [...urls];
    if (config.enabled === false) {
      log(`IndexNow disabled; skipped ${String(all.length)} URL(s)`);
      return { submitted: 0, failed: 0, skipped: all.length, batches: [] };
    }
    if (!KEY_PATTERN.test(config.key)) {
      log('IndexNow key must be 8 to 128 letters, digits or hyphens; nothing sent');
      return { submitted: 0, failed: all.length, skipped: 0, batches: [] };
    }

    const list = urlsToSend(config.host, all);
    const skipped = all.length - list.length;
    if (skipped > 0) {
      log(`IndexNow skipped ${String(skipped)} URL(s) off ${config.host} or repeated`);
    }

    const batches: BatchResult[] = [];
    for (let i = 0; i < list.length; i += MAX_URLS_PER_REQUEST) {
      batches.push(await sendBatch(config, list.slice(i, i + MAX_URLS_PER_REQUEST), limits, log));
    }
    const submitted = batches.filter((b) => b.ok).reduce((n, b) => n + b.urls, 0);
    return { submitted, failed: list.length - submitted, skipped, batches };
  } catch (error) {
    log(`IndexNow submit failed: ${describe(error)}`);
    return { submitted: 0, failed: 0, skipped: 0, batches: [] };
  }
}

/** The key file a site serves so engines can verify submissions. */
export function keyFile(key: string): { path: string; body: string } {
  return { path: `/${key}.txt`, body: key };
}

/**
 * The URLs {@link submitUrls} would send for `host`: http(s) URLs on that host,
 * first occurrence of each, in order. A dry run uses it so its list matches.
 */
export function urlsToSend(host: string, urls: Iterable<string>): string[] {
  const lower = host.toLowerCase();
  const unique = new Set<string>();
  for (const url of urls) {
    if (onHost(url, lower)) unique.add(url);
  }
  return [...unique];
}

function onHost(url: string, host: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.toLowerCase() === host
    );
  } catch {
    return false;
  }
}

interface Limits {
  now: () => number;
  /** When the submission must be done, on the `now` clock. */
  deadline: number;
  deadlineMs: number;
  timeoutMs: number;
}

async function sendBatch(
  config: IndexNowConfig,
  urlList: string[],
  limits: Limits,
  log: (message: string) => void
): Promise<BatchResult> {
  const doFetch = config.fetch ?? fetch;
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const retries = config.retries ?? 3;
  const baseDelay = config.retryDelayMs ?? 1000;
  const body = JSON.stringify({
    host: config.host,
    key: config.key,
    ...(config.keyLocation === undefined ? {} : { keyLocation: config.keyLocation }),
    urlList,
  });

  const pastDeadline = `deadline of ${String(limits.deadlineMs)} ms reached`;
  let result: BatchResult = { urls: urlList.length, ok: false, attempts: 0 };
  for (let attempt = 0; attempt <= retries; attempt++) {
    const remaining = limits.deadline - limits.now();
    if (remaining <= 0) {
      result.error = result.error === undefined ? pastDeadline : `${result.error}; ${pastDeadline}`;
      break;
    }
    result = { urls: urlList.length, ok: false, attempts: attempt + 1 };
    let retryAfterMs: number | undefined;
    try {
      const response = await within(Math.min(limits.timeoutMs, remaining), (signal) =>
        doFetch(config.endpoint ?? DEFAULT_ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body,
          signal,
        })
      );
      result.status = response.status;
      if (response.status === 200 || response.status === 202) {
        result.ok = true;
        log(`IndexNow accepted ${String(urlList.length)} URL(s) (${String(response.status)})`);
        return result;
      }
      result.error = `HTTP ${String(response.status)}`;
      // 400, 403 and 422 mean a bad request, key or host: retrying won't help.
      if (response.status !== 429 && response.status < 500) break;
      retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
    } catch (error) {
      result.error = describe(error);
    }
    if (attempt < retries) {
      const delay = retryAfterMs ?? baseDelay * 2 ** attempt;
      if (limits.now() + delay >= limits.deadline) {
        result.error = `${result.error ?? 'unknown error'}; no retry, ${pastDeadline}`;
        break;
      }
      await sleep(delay);
    }
  }
  log(
    `IndexNow could not submit ${String(urlList.length)} URL(s): ${result.error ?? 'unknown error'}`
  );
  return result;
}

/** Retry-After in seconds, capped at a minute so a publish path never stalls long. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds, 60) * 1000 : undefined;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
