import type { Article } from '@bates-solutions/content-core';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_FEED_PAGES, type FeedPage, feedArticles } from '../feed.js';
import { DEFAULT_FEED_LIMIT } from '../rss.js';
import { article } from './fixtures.js';

/** A source serving `pages` in turn, with cursors "1", "2", ... and none on the last page. */
function source(pages: Article[][]) {
  return vi.fn((cursor: string | undefined): Promise<FeedPage> => {
    const index = cursor === undefined ? 0 : Number(cursor);
    const items = pages[index] ?? [];
    return Promise.resolve(
      index + 1 < pages.length ? { items, cursor: String(index + 1) } : { items }
    );
  });
}

const listed = (prefix: string, count: number): Article[] =>
  Array.from({ length: count }, (_, i) => article(`${prefix}${String(i)}`));
const noindex = (prefix: string, count: number): Article[] =>
  Array.from({ length: count }, (_, i) =>
    article(`${prefix}${String(i)}`, { seo: { noindex: true } })
  );
const ids = (articles: Article[]): string[] => articles.map((a) => a.id);

const links = (prefix: string, count: number): Article[] =>
  Array.from({ length: count }, (_, i) =>
    article(`${prefix}${String(i)}`, { externalUrl: `https://news.example.com/${String(i)}` })
  );

describe('feedArticles', () => {
  it('skips link articles and pages on to fill the limit', async () => {
    const next = source([[...listed('a', 10), ...links('l', 15)], listed('b', 20)]);
    const result = await feedArticles(next);
    expect(result).toHaveLength(DEFAULT_FEED_LIMIT);
    expect(ids(result)).toEqual([...ids(listed('a', 10)), ...ids(listed('b', 10))]);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('fills to the default limit across pages, skipping unlisted articles', async () => {
    const draft = article('d', { status: 'draft' });
    const next = source([
      [...listed('a', 8), ...noindex('n', 12)],
      [draft, ...listed('b', 9), ...noindex('m', 10)],
      listed('c', 20),
    ]);
    const result = await feedArticles(next);
    expect(result).toHaveLength(DEFAULT_FEED_LIMIT);
    expect(ids(result)).toEqual([
      ...ids(listed('a', 8)),
      ...ids(listed('b', 9)),
      ...ids(listed('c', 3)),
    ]);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('calls next with each returned cursor in turn', async () => {
    const next = source([noindex('a', 2), noindex('b', 2), listed('c', 2)]);
    await feedArticles(next);
    expect(next.mock.calls).toEqual([[undefined], ['1'], ['2']]);
  });

  it('stops when the source has no cursor and returns what it has', async () => {
    const next = source([listed('a', 3), [...listed('b', 2), ...noindex('n', 4)]]);
    const result = await feedArticles(next);
    expect(ids(result)).toEqual([...ids(listed('a', 3)), ...ids(listed('b', 2))]);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('stops at maxPages', async () => {
    const pages = Array.from({ length: 10 }, (_, i) => [
      ...listed(`p${String(i)}-`, 1),
      ...noindex(`n${String(i)}-`, 5),
    ]);
    const next = source(pages);
    expect(await feedArticles(next)).toHaveLength(DEFAULT_FEED_PAGES);
    expect(next).toHaveBeenCalledTimes(DEFAULT_FEED_PAGES);
    next.mockClear();
    expect(await feedArticles(next, { maxPages: 2 })).toHaveLength(2);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('stops paging once the limit is reached, mid-page', async () => {
    const next = source([listed('a', 5), listed('b', 5)]);
    expect(ids(await feedArticles(next, { limit: 3 }))).toEqual(ids(listed('a', 3)));
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('stops on an empty last page', async () => {
    const next = source([[]]);
    expect(await feedArticles(next)).toEqual([]);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not call next for a limit of 0', async () => {
    const next = source([listed('a', 5)]);
    expect(await feedArticles(next, { limit: 0 })).toEqual([]);
    expect(next).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses a limit of %s',
    async (limit) => {
      const next = source([]);
      await expect(feedArticles(next, { limit })).rejects.toThrow(
        new RangeError(`Feed limit must be a whole number, got ${String(limit)}`)
      );
      expect(next).not.toHaveBeenCalled();
    }
  );

  it.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses maxPages of %s',
    async (maxPages) => {
      const next = source([]);
      await expect(feedArticles(next, { maxPages })).rejects.toThrow(
        new RangeError(`maxPages must be a whole number from 1, got ${String(maxPages)}`)
      );
      expect(next).not.toHaveBeenCalled();
    }
  );
});

describe('feedArticles with seo.canonical', () => {
  it('keeps syndicated articles: feeds are for readers', async () => {
    const syndicated = article('syn', { seo: { canonical: 'https://news.example.com/story' } });
    const result = await feedArticles(source([[syndicated]]));
    expect(ids(result)).toEqual(['syn']);
  });
});
