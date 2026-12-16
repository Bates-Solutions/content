import type { Article, Page } from '@bates-solutions/content-core';
import type { ContentStore, PublishDueResult, Stored } from '@bates-solutions/content-dynamodb';
import { createIndexNowHook } from '@bates-solutions/content-indexnow';
import { describe, expect, it, vi } from 'vitest';
import {
  type ContentItem,
  type PublishEvents,
  PublishRunError,
  createPublishRunner,
} from '../index.js';

const NOW = '2026-12-16T12:00:00.000Z';
const clock = (): string => NOW;
const body = { type: 'doc' as const, content: [] };

function article(id: string, status: Article['status'] = 'published'): Article {
  return {
    id,
    slug: id,
    title: id,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    status,
    ownerId: 'au-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function page(id: string): Page {
  return {
    id,
    slug: id,
    title: id,
    body,
    status: 'published',
    ownerId: 'au-1',
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** A repository whose `publishDue` returns (or rejects with) the given results in turn, then nothing. */
function repo<T = Article | Page>(
  rounds: (PublishDueResult | Error)[],
  items: Record<string, T | Error> = {}
) {
  const publishDue = vi.fn((_now: string, _options?: { limit?: number | undefined }) => {
    const next = rounds.shift() ?? { published: [], failed: [] };
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  const get = vi.fn((id: string): Promise<Stored<T> | undefined> => {
    const item = items[id];
    if (item instanceof Error) return Promise.reject(item);
    return Promise.resolve(item === undefined ? undefined : { item, rev: 1 });
  });
  return { publishDue, get };
}

/** The two repository methods the runner uses. */
interface Stub {
  publishDue: (now: string, options?: { limit?: number | undefined }) => Promise<PublishDueResult>;
  get: (id: string) => Promise<Stored<unknown> | undefined>;
}

function storeOf(articles: Stub, pages: Stub = repo([])): Pick<ContentStore, 'articles' | 'pages'> {
  return { articles, pages } as unknown as Pick<ContentStore, 'articles' | 'pages'>;
}

const ids = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}${String(i)}`);

describe('createPublishRunner', () => {
  it('publishes due articles and pages at one time, and announces each', async () => {
    const articles = repo([{ published: ['a1', 'a2'], failed: [] }], {
      a1: article('a1'),
      a2: article('a2'),
    });
    const pages = repo([{ published: ['p1'], failed: [] }], { p1: page('p1') });
    const published = vi.fn((_item: ContentItem) => Promise.resolve());
    const run = createPublishRunner({
      store: storeOf(articles, pages),
      events: { published },
      clock,
    });

    const result = await run();

    expect(result).toEqual({
      now: NOW,
      published: { articles: ['a1', 'a2'], pages: ['p1'] },
      failed: [],
    });
    expect(articles.publishDue).toHaveBeenCalledWith(NOW, { limit: 100 });
    expect(pages.publishDue).toHaveBeenCalledWith(NOW, { limit: 100 });
    expect(published.mock.calls.map(([event]) => [event.kind, event.item.id])).toEqual([
      ['article', 'a1'],
      ['article', 'a2'],
      ['page', 'p1'],
    ]);
  });

  it('calls again while a call publishes a full page, and stops after a short one', async () => {
    const articles = repo([
      { published: ids('a', 3), failed: [] },
      { published: ids('b', 3), failed: [] },
      { published: ids('c', 1), failed: [] },
      { published: ids('d', 3), failed: [] },
    ]);
    const result = await createPublishRunner({ store: storeOf(articles), limit: 3, clock })();
    expect(articles.publishDue).toHaveBeenCalledTimes(3);
    expect(result.published.articles).toHaveLength(7);
  });

  it('counts failures towards a full page', async () => {
    const error = new Error('throttled');
    const articles = repo([
      { published: ids('a', 2), failed: [{ id: 'x', error }] },
      { published: [], failed: [] },
    ]);
    await createPublishRunner({ store: storeOf(articles), limit: 3, clock })();
    expect(articles.publishDue).toHaveBeenCalledTimes(2);
  });

  it('stops when a full page publishes nothing, so failed items are not retried in a loop', async () => {
    const error = new Error('throttled');
    const failed = ids('x', 3).map((id) => ({ id, error }));
    const articles = repo([
      { published: ['a'], failed: failed.slice(0, 2) },
      { published: [], failed },
      { published: ['never'], failed: [] },
    ]);
    const result = await createPublishRunner({ store: storeOf(articles), limit: 3, clock })();
    expect(articles.publishDue).toHaveBeenCalledTimes(2);
    expect(result.published.articles).toEqual(['a']);
    expect(result.failed.map((f) => f.id)).toEqual(['x0', 'x1', 'x2']);
  });

  it('reports an item that fails in several rounds once, with its last error', async () => {
    const first = new Error('first');
    const last = new Error('last');
    const articles = repo([
      { published: ['a'], failed: [{ id: 'stuck', error: first }] },
      { published: ['b'], failed: [{ id: 'stuck', error: last }] },
      { published: [], failed: [] },
    ]);
    const result = await createPublishRunner({ store: storeOf(articles), limit: 2, clock })();
    expect(articles.publishDue).toHaveBeenCalledTimes(3);
    expect(result.failed).toEqual([{ kind: 'article', id: 'stuck', error: last }]);
  });

  it('announces what it published before a store call threw, drains pages, then throws', async () => {
    const boom = new Error('query failed');
    const articles = repo([{ published: ['a1', 'a2'], failed: [] }, boom], {
      a1: article('a1'),
      a2: article('a2'),
    });
    const pages = repo<Page>([{ published: ['p1'], failed: [] }], { p1: page('p1') });
    const published = vi.fn((_item: ContentItem) => Promise.resolve());
    const log = vi.fn();
    const thrown = await createPublishRunner({
      store: storeOf(articles, pages),
      events: { published },
      limit: 2,
      clock,
      log,
    })().then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(thrown).toBeInstanceOf(PublishRunError);
    const runError = thrown as PublishRunError;
    expect(runError.errors).toEqual([boom]);
    expect(runError.message).toContain('stopped early: query failed');
    expect(runError.result.published).toEqual({ articles: ['a1', 'a2'], pages: ['p1'] });
    expect(published.mock.calls.map(([event]) => event.item.id)).toEqual(['a1', 'a2', 'p1']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('articles stopped early'));
  });

  it('throws when a store call throws even though nothing else failed', async () => {
    const boom = new Error('query failed');
    const run = createPublishRunner({ store: storeOf(repo([]), repo([boom])), clock });
    await expect(run()).rejects.toThrow(PublishRunError);
  });

  it('reads back and announces at most ten items at a time', async () => {
    const many = ids('a', 25);
    const articles = repo(
      [{ published: many, failed: [] }],
      Object.fromEntries(many.map((id) => [id, article(id)]))
    );
    let inFlight = 0;
    let peak = 0;
    const published = vi.fn(async (_item: ContentItem) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
    });
    await createPublishRunner({ store: storeOf(articles), events: { published }, clock })();
    expect(published).toHaveBeenCalledTimes(25);
    expect(peak).toBe(10);

    let reading = 0;
    let readPeak = 0;
    const slow = repo([{ published: many, failed: [] }]);
    slow.get.mockImplementation(async (id: string) => {
      reading++;
      readPeak = Math.max(readPeak, reading);
      await new Promise((resolve) => setTimeout(resolve, 1));
      reading--;
      return { item: article(id), rev: 1 };
    });
    await createPublishRunner({ store: storeOf(slow), events: { published }, clock })();
    expect(slow.get).toHaveBeenCalledTimes(25);
    expect(readPeak).toBe(10);
  });

  it('starts no new round once the invocation is short of the reserve', async () => {
    const full = (p: string) => ({ published: ids(p, 2), failed: [] });
    const articles = repo([full('a'), full('b'), full('c')]);
    const pages = repo<Page>([full('p'), full('q')]);
    let left = 30_000;
    const context = {
      getRemainingTimeInMillis: () => {
        left -= 15_000;
        return left;
      },
    };
    const result = await createPublishRunner({
      store: storeOf(articles, pages),
      limit: 2,
      reserveMs: 10_000,
      clock,
    })(undefined, context);
    // Articles: round 1 always, round 2 at 15s left, then 0s left stops it. Pages: round 1 only.
    expect(result.published.articles).toEqual([...ids('a', 2), ...ids('b', 2)]);
    expect(result.published.pages).toEqual(ids('p', 2));
  });

  it('ignores the reserve without a Lambda context', async () => {
    const full = (p: string) => ({ published: ids(p, 2), failed: [] });
    const articles = repo([full('a'), full('b'), { published: [], failed: [] }]);
    const result = await createPublishRunner({ store: storeOf(articles), limit: 2, clock })(
      undefined,
      {}
    );
    expect(result.published.articles).toHaveLength(4);
  });

  it('stops at maxRounds per kind', async () => {
    const rounds = Array.from({ length: 5 }, (_, i) => ({
      published: ids(`r${String(i)}-`, 2),
      failed: [],
    }));
    const articles = repo(rounds);
    const result = await createPublishRunner({
      store: storeOf(articles),
      limit: 2,
      maxRounds: 3,
      clock,
    })();
    expect(articles.publishDue).toHaveBeenCalledTimes(3);
    expect(result.published.articles).toHaveLength(6);
  });

  it('reports failures and keeps going when something was published', async () => {
    const error = new Error('throttled');
    const articles = repo([{ published: ['a1'], failed: [{ id: 'a2', error }] }], {
      a1: article('a1'),
    });
    const log = vi.fn();
    const result = await createPublishRunner({ store: storeOf(articles), clock, log })();
    expect(result.failed).toEqual([{ kind: 'article', id: 'a2', error }]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('article a2 failed: throttled'));
  });

  it('throws PublishRunError when every write failed', async () => {
    const error = new Error('down');
    const articles = repo([{ published: [], failed: [{ id: 'a1', error }] }]);
    const pages = repo<Page>([{ published: [], failed: [{ id: 'p1', error }] }]);
    const run = createPublishRunner({ store: storeOf(articles, pages), clock });
    const thrown = await run().then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(thrown).toBeInstanceOf(PublishRunError);
    const runError = thrown as PublishRunError;
    expect(runError.errors).toEqual([error, error]);
    expect(runError.result.failed.map((f) => f.id)).toEqual(['a1', 'p1']);
  });

  it('does not throw when only pages were published', async () => {
    const error = new Error('down');
    const articles = repo([{ published: [], failed: [{ id: 'a1', error }] }]);
    const pages = repo<Page>([{ published: ['p1'], failed: [] }], { p1: page('p1') });
    const result = await createPublishRunner({ store: storeOf(articles, pages), clock })();
    expect(result.published.pages).toEqual(['p1']);
    expect(result.failed.map((f) => f.id)).toEqual(['a1']);
  });

  it('returns an empty result when nothing is due', async () => {
    const result = await createPublishRunner({ store: storeOf(repo([])), clock })();
    expect(result).toEqual({ now: NOW, published: { articles: [], pages: [] }, failed: [] });
  });

  it('skips announcing an item removed, unpublished or unreadable since', async () => {
    const articles = repo([{ published: ['gone', 'draft', 'broken', 'live'], failed: [] }], {
      draft: article('draft', 'draft'),
      broken: new Error('read failed'),
      live: article('live'),
    });
    const published = vi.fn((_item: ContentItem) => Promise.resolve());
    const log = vi.fn();
    const result = await createPublishRunner({
      store: storeOf(articles),
      events: { published },
      clock,
      log,
    })();
    expect(result.published.articles).toEqual(['gone', 'draft', 'broken', 'live']);
    expect(published.mock.calls.map(([event]) => event.item.id)).toEqual(['live']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('article broken: read failed'));
  });

  it('logs a handler that rejects or throws, and still announces the rest', async () => {
    const articles = repo([{ published: ['a1', 'a2', 'a3'], failed: [] }], {
      a1: article('a1'),
      a2: article('a2'),
      a3: article('a3'),
    });
    const seen: string[] = [];
    const events: PublishEvents = {
      published: (event) => {
        if (event.item.id === 'a1') throw new Error('sync boom');
        if (event.item.id === 'a2') return Promise.reject(new Error('async boom'));
        seen.push(event.item.id);
        return Promise.resolve();
      },
    };
    const log = vi.fn();
    const result = await createPublishRunner({ store: storeOf(articles), events, clock, log })();
    expect(result.published.articles).toHaveLength(3);
    expect(seen).toEqual(['a3']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('sync boom'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('async boom'));
  });

  it('reads nothing back when there is no published handler', async () => {
    const articles = repo([{ published: ['a1'], failed: [] }], { a1: article('a1') });
    await createPublishRunner({ store: storeOf(articles), events: {}, clock })();
    expect(articles.get).not.toHaveBeenCalled();
  });

  it('uses the system clock by default', async () => {
    const articles = repo([]);
    const before = Date.now();
    const result = await createPublishRunner({ store: storeOf(articles) })();
    expect(Date.parse(result.now)).toBeGreaterThanOrEqual(before);
    expect(result.now).toMatch(/Z$/);
  });

  it.each([
    [{ limit: 0 }],
    [{ limit: 101 }],
    [{ limit: 1.5 }],
    [{ maxRounds: 0 }],
    [{ maxRounds: 1001 }],
    [{ maxRounds: Number.NaN }],
    [{ reserveMs: -1 }],
    [{ reserveMs: Number.NaN }],
  ])('refuses %j', (options) => {
    expect(() => createPublishRunner({ store: storeOf(repo([])), ...options })).toThrow(RangeError);
  });

  it('takes a content-indexnow hook as its events', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 200 })));
    const hook = createIndexNowHook<ContentItem>(
      { host: 'example.com', key: 'k'.repeat(32), fetch, enabled: true },
      { urlFor: ({ kind, item }) => `https://example.com/${kind}/${item.slug}` }
    );
    const articles = repo([{ published: ['a1'], failed: [] }], { a1: article('a1') });
    await createPublishRunner({ store: storeOf(articles), events: hook, clock })();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
