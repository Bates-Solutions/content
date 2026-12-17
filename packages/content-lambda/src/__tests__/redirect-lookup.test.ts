import type { Article, Page, Redirect, RedirectStatus } from '@bates-solutions/content-core';
import type { ContentStore, ReadOptions } from '@bates-solutions/content-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import {
  type ContentRoutes,
  type HttpApiEvent,
  type RouteMatch,
  createRedirectHandler,
  lookupRedirect,
} from '../index.js';

const T0 = '2026-12-17T12:00:00.000Z';

function article(id: string, slug: string): Article {
  return { id, slug, status: 'published' } as unknown as Article;
}

function page(
  id: string,
  slug: string,
  parentId?: string,
  status: Page['status'] = 'published'
): Page {
  return { id, slug, status, ...(parentId === undefined ? {} : { parentId }) } as unknown as Page;
}

interface Found<T> {
  item: T;
  moved: boolean;
}

/**
 * Just the reads a lookup makes, from maps, recording the read options of
 * each call.
 */
function stubStore() {
  const redirects = new Map<string, Redirect>();
  const articles = new Map<string, Found<Article>>();
  /** By `parentId/slug`, with an empty parent for top-level pages. */
  const pageSlugs = new Map<string, Found<Page>>();
  const pages = new Map<string, Page>();
  const reads: { call: string; consistent: boolean | undefined }[] = [];
  const note = (call: string, options: ReadOptions | undefined) => {
    reads.push({ call, consistent: options?.consistent });
  };
  const store = {
    redirects: {
      get: (path: string, options?: ReadOptions) => {
        note(`redirect ${path}`, options);
        const item = redirects.get(path);
        return Promise.resolve(item === undefined ? undefined : { item, rev: 1 });
      },
    },
    articles: {
      resolveSlug: (slug: string, options?: ReadOptions) => {
        note(`article ${slug}`, options);
        const found = articles.get(slug);
        return Promise.resolve(found === undefined ? undefined : { ...found, rev: 1 });
      },
    },
    pages: {
      resolveSlug: (slug: string, parentId?: string, options?: ReadOptions) => {
        note(`page ${parentId ?? ''}/${slug}`, options);
        const found = pageSlugs.get(`${parentId ?? ''}/${slug}`);
        return Promise.resolve(found === undefined ? undefined : { ...found, rev: 1 });
      },
      get: (id: string, options?: ReadOptions) => {
        note(`page id ${id}`, options);
        const item = pages.get(id);
        return Promise.resolve(item === undefined ? undefined : { item, rev: 1 });
      },
    },
  } as unknown as ContentStore;

  return {
    store,
    reads,
    redirect(from: string, to: string, status: RedirectStatus = 301) {
      redirects.set(from, { from, to, status, createdAt: T0, updatedAt: T0 });
    },
    article(slug: string, item: Article, moved: boolean) {
      articles.set(slug, { item, moved });
    },
    page(slug: string, parentId: string | undefined, item: Page, moved: boolean) {
      pageSlugs.set(`${parentId ?? ''}/${slug}`, { item, moved });
      pages.set(item.id, item);
    },
  };
}

/** Articles under `/blog/<slug>`, pages at their slugs from the top. */
const routes: ContentRoutes = {
  match(path): RouteMatch | undefined {
    const segments = path.split('/').slice(1);
    if (segments[0] === 'blog') {
      return segments.length === 2 ? { kind: 'article', slug: segments[1] ?? '' } : undefined;
    }
    return segments[0] === '' ? undefined : { kind: 'page', slugs: segments };
  },
  article: (item) => `/blog/${item.slug}`,
  page: (_item, slugs) => `/${slugs.join('/')}`,
};

describe('lookupRedirect: stored redirects', () => {
  it.each([301, 302, 307, 308] as const)('answers a stored %i redirect', async (status) => {
    const stub = stubStore();
    stub.redirect('/old', '/new', status);
    expect(await lookupRedirect(stub.store, '/old')).toEqual({
      status,
      location: '/new',
      source: 'redirect',
    });
  });

  it('normalizes the path first: trailing slash, dot segments, fragment, encoding', async () => {
    const stub = stubStore();
    stub.redirect('/caf%C3%A9/menu', '/menu');
    for (const path of ['/café/menu/', '/caf%c3%a9/./menu', '/x/../café/menu#top']) {
      expect((await lookupRedirect(stub.store, path))?.location, path).toBe('/menu');
    }
  });

  it('keeps case: paths are case-sensitive', async () => {
    const stub = stubStore();
    stub.redirect('/Old', '/new');
    expect(await lookupRedirect(stub.store, '/old')).toBeUndefined();
  });

  it('reads nothing for a path that is not on the site', async () => {
    const stub = stubStore();
    for (const path of ['https://evil.example/x', '/\\evil.example', 'old', '/a%zz']) {
      expect(await lookupRedirect(stub.store, path, { routes })).toBeUndefined();
    }
    expect(stub.reads).toEqual([]);
  });

  it('prefers the redirect from the path with its query', async () => {
    const stub = stubStore();
    stub.redirect('/?p=12', '/blog/first');
    stub.redirect('/', '/home');
    expect((await lookupRedirect(stub.store, '/?p=12'))?.location).toBe('/blog/first');
  });

  it('falls back to the path without its query and carries the query to the target', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    expect((await lookupRedirect(stub.store, '/old?utm_source=x&b=2'))?.location).toBe(
      '/new?b=2&utm_source=x'
    );
    expect(stub.reads.map(({ call }) => call)).toEqual([
      'redirect /old?b=2&utm_source=x',
      'redirect /old',
    ]);
  });

  it('looks up the path without a query that cannot be normalized', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    for (const path of ['/old?x=50%', '/old?q=%E9', `/old?x=${'y'.repeat(2100)}`]) {
      expect(await lookupRedirect(stub.store, path), path.slice(0, 20)).toEqual({
        status: 301,
        location: '/new',
        source: 'redirect',
      });
    }
    expect(stub.reads.map(({ call }) => call)).toEqual([
      'redirect /old',
      'redirect /old',
      'redirect /old',
    ]);
  });

  it('reads once for a path whose query normalizes to nothing', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    expect((await lookupRedirect(stub.store, '/old?&#top'))?.location).toBe('/new');
    expect(stub.reads.map(({ call }) => call)).toEqual(['redirect /old']);
  });

  it('adds the query to a target that has one, before its fragment', async () => {
    const stub = stubStore();
    stub.redirect('/a', '/b?x=1');
    stub.redirect('/c', 'https://elsewhere.example/d#part');
    stub.redirect('/e', 'https://elsewhere.example/f?y=2#part');
    expect((await lookupRedirect(stub.store, '/a?q=1'))?.location).toBe('/b?x=1&q=1');
    expect((await lookupRedirect(stub.store, '/c?q=1'))?.location).toBe(
      'https://elsewhere.example/d?q=1#part'
    );
    expect((await lookupRedirect(stub.store, '/e?q=1'))?.location).toBe(
      'https://elsewhere.example/f?y=2&q=1#part'
    );
  });

  it('answers only stored redirects without routes', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'second'), true);
    expect(await lookupRedirect(stub.store, '/blog/first')).toBeUndefined();
    expect(stub.reads.map(({ call }) => call)).toEqual(['redirect /blog/first']);
  });
});

describe('lookupRedirect: moved slugs', () => {
  it('redirects a moved article slug 301 to its current URL, with the query', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'second'), true);
    expect(await lookupRedirect(stub.store, '/blog/first?ref=x', { routes })).toEqual({
      status: 301,
      location: '/blog/second?ref=x',
      source: 'article',
    });
  });

  it('answers nothing for an article at its current slug, or a slug nobody had', async () => {
    const stub = stubStore();
    stub.article('second', article('a1', 'second'), false);
    expect(await lookupRedirect(stub.store, '/blog/second', { routes })).toBeUndefined();
    expect(await lookupRedirect(stub.store, '/blog/never', { routes })).toBeUndefined();
  });

  it('never redirects a path to itself', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'first'), true);
    expect(await lookupRedirect(stub.store, '/blog/first?x=1', { routes })).toBeUndefined();
    const slashed: ContentRoutes = { ...routes, article: (item) => `/blog/${item.slug}/` };
    expect(await lookupRedirect(stub.store, '/blog/first/', { routes: slashed })).toBeUndefined();
    expect(await lookupRedirect(stub.store, '/blog/first', { routes: slashed })).toBeUndefined();
  });

  it('lets a stored redirect win over a moved slug', async () => {
    const stub = stubStore();
    stub.redirect('/blog/first', '/elsewhere', 308);
    stub.article('first', article('a1', 'second'), true);
    expect(await lookupRedirect(stub.store, '/blog/first', { routes })).toEqual({
      status: 308,
      location: '/elsewhere',
      source: 'redirect',
    });
  });

  it('does not read the store for a slug that cannot exist', async () => {
    const stub = stubStore();
    expect(await lookupRedirect(stub.store, '/blog/Not_A_Slug', { routes })).toBeUndefined();
    expect(await lookupRedirect(stub.store, '/About/Team', { routes })).toBeUndefined();
    expect(stub.reads.every(({ call }) => call.startsWith('redirect '))).toBe(true);
  });

  it('redirects a nested page whose own slug moved', async () => {
    const stub = stubStore();
    stub.page('about', undefined, page('p1', 'about'), false);
    stub.page('team', 'p1', page('p2', 'people', 'p1'), true);
    expect(await lookupRedirect(stub.store, '/about/team', { routes })).toEqual({
      status: 301,
      location: '/about/people',
      source: 'page',
    });
  });

  it('redirects a page under an ancestor whose slug moved', async () => {
    const stub = stubStore();
    stub.page('company', undefined, page('p1', 'about'), true);
    stub.page('team', 'p1', page('p2', 'team', 'p1'), false);
    expect((await lookupRedirect(stub.store, '/company/team', { routes }))?.location).toBe(
      '/about/team'
    );
  });

  it('reads the new ancestors of a page moved under another parent', async () => {
    const stub = stubStore();
    stub.page('about', undefined, page('p1', 'about'), false);
    stub.page('careers', undefined, page('p3', 'careers'), false);
    stub.page('jobs', 'p3', page('p4', 'open', 'p3'), false);
    // p2 moved from under p1 to under p4, keeping its slug.
    stub.page('team', 'p1', page('p2', 'team', 'p4'), true);
    expect((await lookupRedirect(stub.store, '/about/team', { routes }))?.location).toBe(
      '/careers/open/team'
    );
    expect(stub.reads.map(({ call }) => call)).toContain('page id p4');
  });

  it('answers nothing for a page path that is current, or whose page is not published', async () => {
    const stub = stubStore();
    stub.page('about', undefined, page('p1', 'about'), false);
    stub.page('team', 'p1', page('p2', 'team', 'p1'), false);
    stub.page('company', undefined, page('p3', 'company'), true);
    stub.page('draft', 'p3', page('p5', 'draft', 'p3', 'draft'), false);
    expect(await lookupRedirect(stub.store, '/about/team', { routes })).toBeUndefined();
    expect(await lookupRedirect(stub.store, '/company/draft', { routes })).toBeUndefined();
    expect(await lookupRedirect(stub.store, '/about/nobody', { routes })).toBeUndefined();
  });

  it('answers nothing for a page whose current ancestors include a draft', async () => {
    const moved = stubStore();
    moved.page('team', undefined, page('p2', 'team', 'p7'), true);
    moved.page('secret-launch', undefined, page('p7', 'secret-launch', undefined, 'draft'), false);
    expect(await lookupRedirect(moved.store, '/team', { routes })).toBeUndefined();

    const resolved = stubStore();
    resolved.page('hidden', undefined, page('p1', 'hidden', undefined, 'draft'), false);
    resolved.page('old', 'p1', page('p2', 'new', 'p1'), true);
    expect(await lookupRedirect(resolved.store, '/hidden/old', { routes })).toBeUndefined();
  });

  it('answers nothing when a page has an ancestor that is gone, or a parent loop', async () => {
    const stub = stubStore();
    stub.page('old', undefined, page('p1', 'new', 'gone'), true);
    expect(await lookupRedirect(stub.store, '/old', { routes })).toBeUndefined();

    const loop = stubStore();
    loop.page('a', undefined, page('l1', 'a', 'l2'), true);
    loop.page('b', undefined, page('l2', 'b', 'l1'), false);
    expect(await lookupRedirect(loop.store, '/a', { routes })).toBeUndefined();
  });

  it('throws when routes give a URL that is not safe in a header', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'second'), true);
    const bad: ContentRoutes = { ...routes, article: () => '/blog/x\r\nset-cookie: a=b' };
    await expect(lookupRedirect(stub.store, '/blog/first', { routes: bad })).rejects.toThrow(
      TypeError
    );
    const spaced: ContentRoutes = { ...routes, article: () => '/blog/a b' };
    await expect(lookupRedirect(stub.store, '/blog/first', { routes: spaced })).rejects.toThrow(
      TypeError
    );
  });
});

describe('lookupRedirect: consistency', () => {
  function walk() {
    const stub = stubStore();
    stub.page('about', undefined, page('p1', 'about'), false);
    stub.page('team', 'p1', page('p2', 'team', 'p9'), true);
    stub.page('x', undefined, page('p9', 'x'), false);
    return stub;
  }

  it('reads eventually consistent by default', async () => {
    const stub = walk();
    await lookupRedirect(stub.store, '/about/team?a=1', { routes });
    expect(stub.reads.length).toBe(5);
    expect(stub.reads.every(({ consistent }) => consistent === false)).toBe(true);
  });

  it('reads strongly consistent when asked', async () => {
    const stub = walk();
    await lookupRedirect(stub.store, '/about/team?a=1', { routes, consistent: true });
    expect(stub.reads.length).toBe(5);
    expect(stub.reads.every(({ consistent }) => consistent === true)).toBe(true);
  });
});

function event(
  path: string,
  options: { method?: string; query?: string; requestContext?: unknown } = {}
): HttpApiEvent {
  return {
    rawPath: path,
    rawQueryString: options.query ?? '',
    headers: {},
    requestContext: (options.requestContext ?? {
      http: { method: options.method ?? 'GET' },
    }) as HttpApiEvent['requestContext'],
  };
}

describe('createRedirectHandler', () => {
  it('answers a permanent redirect with Location and the long cache time', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handler } = createRedirectHandler({ store: stub.store });
    expect(await handler(event('/old'))).toEqual({
      statusCode: 301,
      headers: { location: '/new', 'cache-control': 'public, max-age=300' },
      body: '',
      isBase64Encoded: false,
    });
  });

  it('caches a temporary redirect and a 404 for the short time', async () => {
    const stub = stubStore();
    stub.redirect('/sale', '/winter-sale', 302);
    const { handle } = createRedirectHandler({
      store: stub.store,
      cacheSeconds: 3600,
      shortCacheSeconds: 30,
    });
    const request = (path: string) => ({ method: 'GET', path, query: {}, headers: {} });
    const temporary = await handle(request('/sale'));
    expect(temporary.status).toBe(302);
    expect(temporary.headers['cache-control']).toBe('public, max-age=30');
    const missing = await handle(request('/nothing'));
    expect(missing).toEqual({
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=30',
      },
      body: 'Not found',
    });
  });

  it('looks up the request query from the raw query string', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    stub.redirect('/?p=7', '/blog/seven');
    const { handler } = createRedirectHandler({ store: stub.store });
    expect((await handler(event('/old', { query: 'utm_source=mail' }))).headers['location']).toBe(
      '/new?utm_source=mail'
    );
    expect((await handler(event('/', { query: 'p=7' }))).headers['location']).toBe('/blog/seven');
  });

  it('keeps repeated query parameters from the raw query string', async () => {
    const stub = stubStore();
    stub.redirect('/x?a=1&a=2', '/y');
    stub.redirect('/z', '/w');
    const { handler } = createRedirectHandler({ store: stub.store });
    expect((await handler(event('/x', { query: 'a=1&a=2' }))).headers['location']).toBe('/y');
    expect((await handler(event('/z', { query: 'tag=a&tag=b' }))).headers['location']).toBe(
      '/w?tag=a&tag=b'
    );
  });

  it('redirects a link whose query has a stray percent sign', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handler } = createRedirectHandler({ store: stub.store });
    const result = await handler(event('/old', { query: 'utm_campaign=50%off' }));
    expect(result.statusCode).toBe(301);
    expect(result.headers['location']).toBe('/new');
  });

  it('rebuilds the query from the parsed parameters when there is no raw one', async () => {
    const stub = stubStore();
    stub.redirect('/?p=7', '/blog/seven');
    const { handle } = createRedirectHandler({ store: stub.store });
    const response = await handle({ method: 'GET', path: '/', query: { p: '7' }, headers: {} });
    expect(response.headers['location']).toBe('/blog/seven');
  });

  it('redirects moved slugs with routes', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'second'), true);
    const { handler } = createRedirectHandler({ store: stub.store, routes });
    const result = await handler(event('/blog/first'));
    expect(result.statusCode).toBe(301);
    expect(result.headers['location']).toBe('/blog/second');
  });

  it('reads the path from pathParam when set, and ignores the request path', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handler } = createRedirectHandler({ store: stub.store, pathParam: 'path' });
    const found = await handler(event('/redirects', { query: 'path=%2Fold%3Fa%3D1' }));
    expect(found.statusCode).toBe(301);
    expect(found.headers['location']).toBe('/new?a=1');
    const missing = await handler(event('/old'));
    expect(missing.statusCode).toBe(400);
    expect(missing.headers['cache-control']).toBe('no-store');
  });

  it('does not let a viewer choose the path without pathParam', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handler } = createRedirectHandler({ store: stub.store });
    expect((await handler(event('/anything', { query: 'path=/old' }))).statusCode).toBe(404);
  });

  it('answers HEAD with the headers only', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handle } = createRedirectHandler({ store: stub.store });
    const found = await handle({ method: 'HEAD', path: '/old', query: {}, headers: {} });
    expect(found.status).toBe(301);
    expect(found.body).toBeUndefined();
    const missing = await handle({ method: 'HEAD', path: '/none', query: {}, headers: {} });
    expect(missing.status).toBe(404);
    expect(missing.body).toBeUndefined();
  });

  it('refuses other methods with 405 and Allow', async () => {
    const stub = stubStore();
    const { handler } = createRedirectHandler({ store: stub.store });
    const result = await handler(event('/old', { method: 'POST' }));
    expect(result.statusCode).toBe(405);
    expect(result.headers['allow']).toBe('GET, HEAD');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(stub.reads).toEqual([]);
  });

  it('uses the host 404, adding the short cache time unless it sets its own', async () => {
    const stub = stubStore();
    const notFound = vi.fn(() => ({
      status: 404,
      headers: { 'content-type': 'text/html' },
      body: '<h1>Gone fishing</h1>',
    }));
    const { handle } = createRedirectHandler({ store: stub.store, notFound });
    const request = { method: 'GET', path: '/none', query: {}, headers: {} };
    expect(await handle(request)).toEqual({
      status: 404,
      headers: { 'content-type': 'text/html', 'cache-control': 'public, max-age=60' },
      body: '<h1>Gone fishing</h1>',
    });
    expect(notFound).toHaveBeenCalledWith(request);

    const own = createRedirectHandler({
      store: stub.store,
      notFound: () => ({ status: 404, headers: { 'Cache-Control': 'no-cache' }, body: 'x' }),
    });
    expect((await own.handle(request)).headers).toEqual({ 'Cache-Control': 'no-cache' });
    const head = await own.handle({ ...request, method: 'HEAD' });
    expect(head.body).toBeUndefined();
  });

  it('answers a failing store with an uncached 500 and logs it', async () => {
    const stub = stubStore();
    const store = {
      ...stub.store,
      redirects: { get: () => Promise.reject(new Error('throttled')) },
    } as unknown as ContentStore;
    const log = vi.fn();
    const { handler } = createRedirectHandler({ store, log });
    const result = await handler(event('/old'));
    expect(result.statusCode).toBe(500);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('throttled'));
  });

  it('answers an event that is not payload 2.0 with a logged 500', async () => {
    const log = vi.fn();
    const { handler } = createRedirectHandler({ store: stubStore().store, log });
    const result = await handler(event('/old', { requestContext: {} }));
    expect(result.statusCode).toBe(500);
    expect(log).toHaveBeenCalledOnce();
  });

  it('exposes lookup with the handler options', async () => {
    const stub = stubStore();
    stub.article('first', article('a1', 'second'), true);
    const { lookup } = createRedirectHandler({ store: stub.store, routes, consistent: true });
    expect((await lookup('/blog/first'))?.location).toBe('/blog/second');
    expect(stub.reads.every(({ consistent }) => consistent === true)).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN])('refuses cache times that are not whole seconds: %s', (value) => {
    const store = stubStore().store;
    expect(() => createRedirectHandler({ store, cacheSeconds: value })).toThrow(RangeError);
    expect(() => createRedirectHandler({ store, shortCacheSeconds: value })).toThrow(RangeError);
  });

  it('allows a cache time of 0', async () => {
    const stub = stubStore();
    stub.redirect('/old', '/new');
    const { handle } = createRedirectHandler({ store: stub.store, cacheSeconds: 0 });
    const result = await handle({ method: 'GET', path: '/old', query: {}, headers: {} });
    expect(result.headers['cache-control']).toBe('public, max-age=0');
  });
});
