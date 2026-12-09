import { type IndexNowConfig, type SubmitResult, submitUrls } from './submit.js';

/**
 * Handlers for the content library's publish events. Each resolves once the
 * submission finishes and never rejects, so a publish path can await it or
 * fire and forget.
 */
export interface IndexNowHook<T> {
  /** An item went live, or a live item changed. */
  published(item: T): Promise<SubmitResult>;
  /** A live item was unpublished or archived: engines should recrawl and drop it. */
  unpublished(item: T): Promise<SubmitResult>;
  /**
   * A live item's URL changed. Both URLs are sent: the old one now redirects,
   * the new one is new.
   */
  urlChanged(item: T, previousUrl: string): Promise<SubmitResult>;
}

export interface IndexNowHookOptions<T> {
  /** The item's public URL. */
  urlFor: (item: T) => string;
  /**
   * Other pages the change affects, such as the home page, category archives
   * or feeds. Default: none.
   */
  relatedUrls?: ((item: T) => Iterable<string>) | undefined;
}

/**
 * Builds publish-event handlers over {@link submitUrls}. Generic over the item
 * so it works with any article or page shape: the host maps an item to its URL.
 */
export function createIndexNowHook<T>(
  config: IndexNowConfig,
  options: IndexNowHookOptions<T>
): IndexNowHook<T> {
  const urls = (item: T, extra: string[] = []): string[] => {
    try {
      return [options.urlFor(item), ...extra, ...(options.relatedUrls?.(item) ?? [])];
    } catch (error) {
      config.log?.(
        `IndexNow could not build URLs: ${error instanceof Error ? error.message : String(error)}`
      );
      return [];
    }
  };
  return {
    published: (item) => submitUrls(config, urls(item)),
    unpublished: (item) => submitUrls(config, urls(item)),
    urlChanged: (item, previousUrl) => submitUrls(config, urls(item, [previousUrl])),
  };
}
