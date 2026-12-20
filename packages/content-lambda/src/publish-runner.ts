import type { Fields } from '@bates-solutions/content-core';
import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { type Clock, systemClock } from './clock.js';
import {
  type ContentItem,
  type Log,
  type PublishEvents,
  describeError,
  fireEvent,
  settle,
} from './events.js';

/** `A` and `P` are the types of articles' and pages' `fields`, from the store. */
export interface PublishRunnerOptions<A extends Fields = Fields, P extends Fields = Fields> {
  /** The site's store. Only its articles and pages are used. */
  store: Pick<ContentStore<A, P>, 'articles' | 'pages'>;
  /** Called for each item the run publishes. */
  events?: PublishEvents<ContentItem<A, P>> | undefined;
  clock?: Clock | undefined;
  /** Items per store call, 1 to 100. Default 100. */
  limit?: number | undefined;
  /** Store calls per kind in one run, so a backlog drains without a run going on forever. Default 10. */
  maxRounds?: number | undefined;
  /**
   * Milliseconds of the invocation to keep for announcing: no new store call
   * starts once Lambda's remaining time is below this, except each kind's
   * first. Default 10000.
   */
  reserveMs?: number | undefined;
  log?: Log | undefined;
}

/** The part of Lambda's context object the runner reads. */
export interface InvocationContext {
  getRemainingTimeInMillis?: (() => number) | undefined;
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
  /**
   * Items whose write threw, once each with the last error. They stay
   * scheduled, so the next run tries them again.
   */
  failed: PublishFailure[];
}

/**
 * Thrown when a run published nothing and every write it tried failed, or
 * when a store call itself threw and stopped a kind early. `result` holds what
 * the run did publish and announce before then; `errors` holds the causes.
 */
export class PublishRunError extends AggregateError {
  readonly result: PublishRunResult;

  constructor(result: PublishRunResult, errors: readonly unknown[], message: string) {
    super(errors, message);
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

type Repo = ContentStore['articles'] | ContentStore['pages'];

interface Drained {
  published: string[];
  /** By id, in first-seen order, with the last error. */
  failed: Map<string, unknown>;
  /** What a store call threw, if one did. */
  stopped?: { error: unknown };
}

/**
 * A handler for a scheduled Lambda (an EventBridge Scheduler target, say every
 * minute) that publishes every scheduled article and page whose time has come,
 * then fires `published` for each one.
 *
 * A run calls `publishDue` again while a call returns a full page (`limit`
 * items published or failed) and published at least one of them, up to
 * `maxRounds` calls per kind. Items a racing edit changed are skipped by the
 * store and come round again. A write that throws is reported in `failed` and
 * stays due.
 *
 * The run throws {@link PublishRunError} when every write failed and nothing
 * was published, so Lambda's retries and error alarms see an outage, not one
 * bad item; and when a store call itself threw. Either way, whatever the run
 * did publish is announced first.
 */
export function createPublishRunner<A extends Fields = Fields, P extends Fields = Fields>(
  options: PublishRunnerOptions<A, P>
): (event?: unknown, context?: InvocationContext) => Promise<PublishRunResult> {
  const limit = count('limit', options.limit, MAX_LIMIT, MAX_LIMIT);
  const maxRounds = count('maxRounds', options.maxRounds, 10, 1000);
  const reserveMs = options.reserveMs ?? 10_000;
  if (!Number.isFinite(reserveMs) || reserveMs < 0) {
    throw new RangeError('content-lambda: reserveMs must be a number from 0 up');
  }
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  // Items are read back as stored, with `fields` the store checked against A and P.
  const store = options.store as Pick<ContentStore, 'articles' | 'pages'>;
  const events = options.events as PublishEvents | undefined;

  async function drain(repo: Repo, now: string, outOfTime: () => boolean): Promise<Drained> {
    const drained: Drained = { published: [], failed: new Map() };
    try {
      for (let round = 0; round < maxRounds; round++) {
        // Stop in time to announce what was published: a timeout after the writes would lose
        // those events for good, since the next run won't see the items as due.
        if (round > 0 && outOfTime()) break;
        const result = await repo.publishDue(now, { limit });
        drained.published.push(...result.published);
        for (const { id, error } of result.failed) drained.failed.set(id, error);
        // Less than a full page, or a page of nothing but skips and failures: stop. Failed items
        // stay first in the index, so another call would only fail them again.
        if (
          result.published.length === 0 ||
          result.published.length + result.failed.length < limit
        ) {
          break;
        }
      }
    } catch (error) {
      drained.stopped = { error };
    }
    return drained;
  }

  async function announce(kind: ContentItem['kind'], repo: Repo, ids: readonly string[]) {
    if (events?.published === undefined) return;
    const reads = await settle(ids, async (id) => {
      try {
        const stored = await repo.get(id);
        // Removed or unpublished since: nothing went live to announce.
        return stored?.item.status === 'published' ? stored.item : undefined;
      } catch (error) {
        log(`content-lambda: could not read published ${kind} ${id}: ${describeError(error)}`);
        return undefined;
      }
    });
    const calls = reads
      .map((read) => (read.status === 'fulfilled' ? read.value : undefined))
      .filter((item) => item !== undefined)
      .map((item) => [{ kind, item } as ContentItem] as const);
    await fireEvent('published', events.published, calls, log);
  }

  return async (_event, context) => {
    const now = clock();
    const remaining = context?.getRemainingTimeInMillis;
    const outOfTime = (): boolean => remaining !== undefined && remaining() < reserveMs;
    const kinds = [
      ['article', store.articles],
      ['page', store.pages],
    ] as const;
    const drained: Drained[] = [];
    for (const [, repo] of kinds) drained.push(await drain(repo, now, outOfTime));
    await Promise.all(
      kinds.map(([kind, repo], i) => announce(kind, repo, drained[i]?.published ?? []))
    );

    const failed: PublishFailure[] = [];
    const stopped: unknown[] = [];
    kinds.forEach(([kind], i) => {
      const { failed: byId, stopped: stop } = drained[i] as Drained;
      for (const [id, error] of byId) failed.push({ kind, id, error });
      if (stop !== undefined) {
        stopped.push(stop.error);
        log(`content-lambda: publishing ${kind}s stopped early: ${describeError(stop.error)}`);
      }
    });
    const [articles, pages] = drained.map((d) => d.published) as [string[], string[]];
    const result: PublishRunResult = { now, published: { articles, pages }, failed };
    for (const failure of failed) {
      log(
        `content-lambda: publishing ${failure.kind} ${failure.id} failed: ${describeError(failure.error)}`
      );
    }

    if (stopped.length > 0) {
      throw new PublishRunError(
        result,
        stopped,
        `content-lambda: the scheduled publish run stopped early: ${stopped.map(describeError).join('; ')}`
      );
    }
    if (failed.length > 0 && articles.length === 0 && pages.length === 0) {
      throw new PublishRunError(
        result,
        failed.map((failure) => failure.error),
        `content-lambda: all ${String(failed.length)} scheduled publish write(s) failed`
      );
    }
    return result;
  };
}
