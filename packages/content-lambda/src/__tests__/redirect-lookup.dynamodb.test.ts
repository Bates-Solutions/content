import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContentRoutes, type RedirectHandler, createRedirectHandler } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-17T12:00:00.000Z';
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };
const editor: Actor = { authorId: 'au-1', role: 'editor' };

/** Articles under `/blog/<slug>`, pages at their slugs from the top. */
const routes: ContentRoutes = {
  match(path) {
    const segments = path.split('/').slice(1);
    if (segments[0] === 'blog') {
      return segments.length === 2 ? { kind: 'article', slug: segments[1] ?? '' } : undefined;
    }
    return segments[0] === '' ? undefined : { kind: 'page', slugs: segments };
  },
  article: (item) => `/blog/${item.slug}`,
  page: (_item, slugs) => `/${slugs.join('/')}`,
};

function ok<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

async function publishArticle(
  store: ContentStore,
  id: string,
  slug: string,
  externalUrl?: string,
  publish = true
): Promise<void> {
  const created = ok(
    await store.articles.create(
      {
        id,
        slug,
        title: id,
        body,
        authorIds: ['au-1'],
        categoryIds: [],
        tagIds: [],
        ownerId: 'au-1',
        ...(externalUrl === undefined ? {} : { externalUrl }),
      },
      T0
    )
  );
  if (publish) ok(await store.articles.act(id, created.rev, { type: 'publish' }, editor, T0));
}

async function publishPage(
  store: ContentStore,
  id: string,
  slug: string,
  parentId?: string
): Promise<void> {
  const created = ok(
    await store.pages.create(
      {
        id,
        slug,
        title: id,
        body,
        ownerId: 'au-1',
        ...(parentId === undefined ? {} : { parentId }),
      },
      T0
    )
  );
  ok(await store.pages.act(id, created.rev, { type: 'publish' }, editor, T0));
}

describe.skipIf(endpoint === undefined)('redirect lookup (DynamoDB Local)', () => {
  let local: LocalStore;
  let redirects: RedirectHandler;

  beforeAll(async () => {
    local = await createLocalStore();
    redirects = createRedirectHandler({ store: local.store, routes });
  });

  afterAll(async () => {
    await local.drop();
  });

  const get = (path: string, query = '') =>
    redirects.handler({
      rawPath: path,
      rawQueryString: query,
      requestContext: { http: { method: 'GET' } },
    });

  it('redirects an article slug change 301 to the new URL', async () => {
    const { store } = local;
    await publishArticle(store, 'a1', 'first-post');
    const rev = (await store.articles.get('a1'))?.rev ?? 0;
    ok(await store.articles.update('a1', rev, { slug: 'better-title' }, T0));

    const moved = await get('/blog/first-post', 'utm_source=feed');
    expect(moved.statusCode).toBe(301);
    expect(moved.headers['location']).toBe('/blog/better-title?utm_source=feed');
    expect(moved.headers['cache-control']).toBe('public, max-age=300');

    expect((await get('/blog/better-title')).statusCode).toBe(404);
    expect((await get('/blog/never-was')).statusCode).toBe(404);
  });

  it('lets a stored redirect win over a slug match', async () => {
    const { store } = local;
    await publishArticle(store, 'a2', 'launch');
    const rev = (await store.articles.get('a2'))?.rev ?? 0;
    ok(await store.articles.update('a2', rev, { slug: 'launch-day' }, T0));
    ok(await store.redirects.put({ from: '/blog/launch', to: '/news', status: 302 }, T0));

    const result = await get('/blog/launch');
    expect(result.statusCode).toBe(302);
    expect(result.headers['location']).toBe('/news');
    expect(result.headers['cache-control']).toBe('public, max-age=60');
  });

  it('follows a parent page slug change to a nested page', async () => {
    const { store } = local;
    await publishPage(store, 'p1', 'company');
    await publishPage(store, 'p2', 'team', 'p1');
    const rev = (await store.pages.get('p1'))?.rev ?? 0;
    ok(await store.pages.update('p1', rev, { slug: 'about' }, T0));

    const result = await get('/company/team');
    expect(result.statusCode).toBe(301);
    expect(result.headers['location']).toBe('/about/team');
    expect((await get('/about/team')).statusCode).toBe(404);
  });

  it('follows a page moved under another parent', async () => {
    const { store } = local;
    await publishPage(store, 'p3', 'careers');
    await publishPage(store, 'p4', 'jobs', 'p3');
    await publishPage(store, 'p5', 'interns');
    const rev = (await store.pages.get('p5'))?.rev ?? 0;
    ok(await store.pages.update('p5', rev, { parentId: 'p4' }, T0));

    expect((await get('/interns')).headers['location']).toBe('/careers/jobs/interns');
  });

  it('does not redirect to a page under a draft parent', async () => {
    const { store } = local;
    await publishPage(store, 'p6', 'press');
    ok(
      await store.pages.create(
        { id: 'p7', slug: 'secret-launch', title: 'p7', body, ownerId: 'au-1' },
        T0
      )
    );
    const rev = (await store.pages.get('p6'))?.rev ?? 0;
    ok(await store.pages.update('p6', rev, { parentId: 'p7' }, T0));
    expect((await get('/press')).statusCode).toBe(404);
  });

  it('sends a link article, at its slug now or before, 302 to the outside URL', async () => {
    const { store } = local;
    await publishArticle(store, 'l1', 'press', 'https://news.example.com/story?id=7');
    const rev = (await store.articles.get('l1'))?.rev ?? 0;
    ok(await store.articles.update('l1', rev, { slug: 'press-2' }, T0));

    for (const path of ['/blog/press', '/blog/press-2']) {
      const answer = await get(path, 'utm_source=feed');
      expect(answer.statusCode).toBe(302);
      expect(answer.headers['location']).toBe('https://news.example.com/story?id=7');
    }
  });

  it('does not reveal a draft link article', async () => {
    await publishArticle(local.store, 'l2', 'secret', 'https://news.example.com/secret', false);
    expect((await get('/blog/secret')).statusCode).toBe(404);
  });

  it('does not redirect from an old slug once the item is unpublished', async () => {
    const { store } = local;
    await publishArticle(store, 'a3', 'old-news');
    let rev = (await store.articles.get('a3'))?.rev ?? 0;
    rev = ok(await store.articles.update('a3', rev, { slug: 'new-news' }, T0)).rev;
    expect((await get('/blog/old-news')).statusCode).toBe(301);
    ok(await store.articles.act('a3', rev, { type: 'unpublish' }, editor, T0));
    expect((await get('/blog/old-news')).statusCode).toBe(404);
  });
});
