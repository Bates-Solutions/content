import type { Article } from '@bates-solutions/content-core';
import { DEFAULT_FEED_LIMIT } from './rss.js';
import { isListed } from './site.js';

/**
 * One page from a list source: the articles and the cursor for the next page.
 * A store page such as content-dynamodb's `listByTerm` holds `{ item, rev }`
 * records, so map them to `item` first.
 */
export interface FeedPage {
  items: readonly Article[];
  /** Present when there may be more: passed back to fetch the next page. */
  cursor?: string | undefined;
}

export interface FeedArticlesOptions {
  /** Listed articles to collect. Default 20, the feed default. */
  limit?: number | undefined;
  /** Most pages to fetch, so a source full of unlisted articles can't page forever. Default 5. */
  maxPages?: number | undefined;
}

/** Default number of pages {@link feedArticles} fetches. */
export const DEFAULT_FEED_PAGES = 5;

/**
 * Up to `limit` listed articles from a paged source, newest first when the
 * source is. A page can hold unlisted (noindex or unpublished) articles, or
 * come back short, so one page may not fill a feed: this keeps calling `next`
 * with each cursor until it has `limit` listed articles, the source has no
 * cursor, or it has fetched `maxPages` pages. Pass the result to `renderRss`.
 * Throws a `RangeError` for a `limit` that isn't a whole number or a
 * `maxPages` below 1.
 */
export async function feedArticles(
  next: (cursor: string | undefined) => Promise<FeedPage>,
  options: FeedArticlesOptions = {}
): Promise<Article[]> {
  const limit = options.limit ?? DEFAULT_FEED_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`Feed limit must be a whole number, got ${String(limit)}`);
  }
  const maxPages = options.maxPages ?? DEFAULT_FEED_PAGES;
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new RangeError(`maxPages must be a whole number from 1, got ${String(maxPages)}`);
  }
  const found: Article[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < maxPages && found.length < limit; page++) {
    const result = await next(cursor);
    for (const article of result.items) {
      if (isListed(article)) found.push(article);
      if (found.length === limit) return found;
    }
    if (result.cursor === undefined) break;
    cursor = result.cursor;
  }
  return found;
}
