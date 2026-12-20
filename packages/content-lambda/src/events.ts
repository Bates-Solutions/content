import type { Article, Fields, Page } from '@bates-solutions/content-core';

/**
 * An article or a page, tagged so a hook can build the right URL. `A` and `P`
 * are the types of their `fields`, as in the store.
 */
export type ContentItem<A extends Fields = Fields, P extends Fields = Fields> =
  { kind: 'article'; item: Article<A> } | { kind: 'page'; item: Page<P> };

/**
 * What happens to a live item, for post-publish work: search engine pings,
 * cache purges, rebuild triggers. Every handler is optional. The shape matches
 * content-indexnow's `IndexNowHook`, so `createIndexNowHook<ContentItem>(...)`
 * passes straight in.
 */
export interface PublishEvents<T = ContentItem> {
  /** An item went live, or a live item changed. */
  published?: ((item: T) => Promise<unknown>) | undefined;
  /** A live item was unpublished or archived. */
  unpublished?: ((item: T) => Promise<unknown>) | undefined;
  /** A live item's URL changed; `previousUrl` now redirects to it. */
  urlChanged?: ((item: T, previousUrl: string) => Promise<unknown>) | undefined;
}

/** Where handlers report problems they recover from. Default: nowhere. */
export type Log = (message: string) => void;

/** A short description of a thrown value, for a log line. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** At most this many reads or handler calls run at once, so a big run doesn't flood a downstream service. */
export const CONCURRENCY = 10;

/**
 * Calls `fn` for each item, at most `concurrency` at a time, and settles them
 * all. A call that throws before returning a promise is caught too.
 */
export async function settle<T, R>(
  items: readonly T[],
  fn: (item: T) => Promise<R>,
  concurrency: number = CONCURRENCY
): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      try {
        results[index] = { status: 'fulfilled', value: await fn(items[index] as T) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Runs one event handler for each item, {@link CONCURRENCY} at a time, and
 * waits for them all. A handler that throws or rejects is logged and never
 * fails the caller: the write that raised the event has already happened.
 */
export async function fireEvent<T, A extends unknown[]>(
  name: string,
  handler: ((item: T, ...args: A) => Promise<unknown>) | undefined,
  calls: readonly (readonly [T, ...A])[],
  log: Log
): Promise<void> {
  if (handler === undefined) return;
  const results = await settle(calls, ([item, ...args]) => handler(item, ...args));
  for (const result of results) {
    if (result.status === 'rejected') {
      log(`content-lambda: the ${name} event handler failed: ${describeError(result.reason)}`);
    }
  }
}
