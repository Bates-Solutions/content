import type { Article, Page } from '@bates-solutions/content-core';

/** An article or a page, tagged so a hook can build the right URL. */
export type ContentItem = { kind: 'article'; item: Article } | { kind: 'page'; item: Page };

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

/**
 * Runs one event handler for each item, all at once, and waits for them all.
 * A handler that throws or rejects is logged and never fails the caller: the
 * write that raised the event has already happened.
 */
export async function fireEvent<T, A extends unknown[]>(
  name: string,
  handler: ((item: T, ...args: A) => Promise<unknown>) | undefined,
  calls: readonly (readonly [T, ...A])[],
  log: Log
): Promise<void> {
  if (handler === undefined) return;
  const results = await Promise.allSettled(
    // An async wrapper, so a handler that throws before returning a promise is caught too.
    calls.map(async ([item, ...args]) => handler(item, ...args))
  );
  for (const result of results) {
    if (result.status === 'rejected') {
      log(`content-lambda: the ${name} event handler failed: ${describeError(result.reason)}`);
    }
  }
}
