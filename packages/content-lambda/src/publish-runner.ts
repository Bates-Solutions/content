import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { type Clock, systemClock } from './clock.js';
import {
  type ContentItem,
  type Log,
  type PublishEvents,
  describeError,
  fireEvent,
} from './events.js';

export interface PublishRunnerOptions {
  /** The site's store. Only its articles and pages are used. */
  store: Pick<ContentStore, 'articles' | 'pages'>;
  /** Called for each item the run publishes. */
  events?: PublishEvents | undefined;
  clock?: Clock | undefined;
  /** Items published per store call, 1 to 100. Default 100. */
  limit?: number | undefined;
  /** Store calls per kind in one run, so a backlog drains without a run going on forever. Default 10. */
  maxRounds?: number | undefined;
  log?: Log | undefined;
}

export interface PublishFailure {
  kind: ContentItem['kind'];
  id: string;
  error: unknown;
}

export interface PublishRunResult {
  /** The time the run published at. */
  now: string;
  published: { articles: string[]; pages: string[] };
  /** Items whose write threw. They stay scheduled, so the next run tries them again. */
  failed: PublishFailure[];
}

/** Thrown when a run published nothing and every write it tried failed. */
export class PublishRunError extends AggregateError {
  readonly result: PublishRunResult;

  constructor(result: PublishRunResult) {
    super(
      result.failed.map((failure) => failure.error),
      `content-lambda: all ${String(result.failed.length)} scheduled publish write(s) failed`
    );
    this.name = 'PublishRunError';
    this.result = result;
  }
}

const MAX_LIMIT = 100;

function count(name: string, value: number | undefined, fallback: number, max: number): number {
  const n = value ?? fallback;
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw new RangeError(`content-lambda: ${name} must be a whole number from 1 to ${String(max)}`);
  }
  return n;
}

/**
 * A handler for a scheduled Lambda (an EventBridge Scheduler target, say every
 * minute) that publishes every scheduled article and page whose time has come,
 * then fires `published` for each one.
 *
 * A run calls `publishDue` until a call publishes less than `limit` or nothing
 * at all, up to `maxRounds` per kind. Items a racing edit changed are skipped
 * by the store and come round again. A write that throws is reported in
 * `failed` and stays due. The run throws {@link PublishRunError} only when
 * every write failed and nothing was published, so Lambda's retries and error
 * alarms see an outage, not one bad item.
 */
export function createPublishRunner(
  options: PublishRunnerOptions
): (event?: unknown) => Promise<PublishRunResult> {
  const limit = count('limit', options.limit, MAX_LIMIT, MAX_LIMIT);
  const maxRounds = count('maxRounds', options.maxRounds, 10, 1000);
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const { store, events } = options;

  async function drain(
    kind: ContentItem['kind'],
    repo: ContentStore['articles'] | ContentStore['pages'],
    now: string,
    failed: PublishFailure[]
  ): Promise<string[]> {
    const published: string[] = [];
    for (let round = 0; round < maxRounds; round++) {
      const result = await repo.publishDue(now, { limit });
      published.push(...result.published);
      failed.push(...result.failed.map(({ id, error }) => ({ kind, id, error })));
      // Less than a full page, or a page of nothing but skips and failures: stop. Failed items
      // stay first in the index, so another call would only fail them again.
      if (result.published.length === 0 || result.published.length + result.failed.length < limit) {
        break;
      }
    }
    return published;
  }

  async function announce(
    kind: ContentItem['kind'],
    repo: ContentStore['articles'] | ContentStore['pages'],
    ids: readonly string[]
  ): Promise<void> {
    if (events?.published === undefined) return;
    const items = await Promise.all(
      ids.map(async (id) => {
        try {
          const stored = await repo.get(id);
          // Removed or unpublished since: nothing went live to announce.
          return stored?.item.status === 'published' ? stored.item : undefined;
        } catch (error) {
          log(`content-lambda: could not read published ${kind} ${id}: ${describeError(error)}`);
          return undefined;
        }
      })
    );
    const calls = items
      .filter((item) => item !== undefined)
      .map((item) => [{ kind, item } as ContentItem] as const);
    await fireEvent('published', events.published, calls, log);
  }

  return async () => {
    const now = clock();
    const failed: PublishFailure[] = [];
    const articles = await drain('article', store.articles, now, failed);
    const pages = await drain('page', store.pages, now, failed);
    await Promise.all([
      announce('article', store.articles, articles),
      announce('page', store.pages, pages),
    ]);
    const result: PublishRunResult = { now, published: { articles, pages }, failed };
    for (const failure of failed) {
      log(
        `content-lambda: publishing ${failure.kind} ${failure.id} failed: ${describeError(failure.error)}`
      );
    }
    if (failed.length > 0 && articles.length === 0 && pages.length === 0) {
      throw new PublishRunError(result);
    }
    return result;
  };
}
