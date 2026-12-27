import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import {
  type AdminRequest,
  type AdminResponse,
  type ContentItem,
  ERROR_STATUS,
  type HttpApiEvent,
  createAdminApi,
} from '../index.js';
import { fakeStore } from './fake-store.js';

const NOW = '2026-12-16T12:00:00.000Z';
const LATER = '2026-12-17T12:00:00.000Z';
const body = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
const editor: Actor = { authorId: 'ed', role: 'editor' };
const author: Actor = { authorId: 'au', role: 'author' };
const contributor: Actor = { authorId: 'co', role: 'contributor' };

const article = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  slug: id,
  title: id,
  body,
  authorIds: ['au'],
  categoryIds: [],
  tagIds: [],
  ...extra,
});

/** An API over a fake store whose actor is whoever the request's `x-actor` header names. */
function setup(options: { urlFor?: (item: ContentItem) => string } = {}) {
  const fake = fakeStore();
  const actors: Record<string, Actor> = { ed: editor, au: author, co: contributor };
  const published = vi.fn((_item: ContentItem) => Promise.resolve());
  const unpublished = vi.fn((_item: ContentItem) => Promise.resolve());
  const urlChanged = vi.fn((_item: ContentItem, _previous: string) => Promise.resolve());
  const log = vi.fn();
  const api = createAdminApi({
    store: fake.store,
    actor: (request) => actors[request.headers['x-actor'] ?? ''],
    events: { published, unpublished, urlChanged },
    clock: () => NOW,
    log,
    ...options,
  });
  async function call(
    who: string,
    method: string,
    path: string,
    payload?: unknown,
    extra: Partial<AdminRequest> = {}
  ): Promise<{ status: number; body: Record<string, unknown>; response: AdminResponse }> {
    const response = await api.handle({
      method,
      path,
      query: {},
      headers: { 'x-actor': who, ...extra.headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      ...(extra.query === undefined ? {} : { query: extra.query }),
      ...(extra.body === undefined ? {} : { body: extra.body }),
    });
    const parsed = response.body === undefined ? {} : (JSON.parse(response.body) as object);
    return { status: response.status, body: parsed as Record<string, unknown>, response };
  }
  /** Creates an article owned by `owner`, moved along by an editor to `status`. */
  async function seed(id: string, owner: string, status = 'draft'): Promise<number> {
    const created = await call('ed', 'POST', '/articles', { ...article(id), ownerId: owner });
    let rev = created.body['rev'] as number;
    const steps: Record<string, unknown[]> = {
      draft: [],
      in_review: [{ type: 'submit' }],
      scheduled: [{ type: 'schedule', at: LATER }],
      published: [{ type: 'publish' }],
      archived: [{ type: 'archive' }],
    };
    for (const action of steps[status] ?? []) {
      const acted = await call('ed', 'POST', `/articles/${id}/actions`, { rev, action });
      rev = acted.body['rev'] as number;
    }
    published.mockClear();
    unpublished.mockClear();
    return rev;
  }
  return { ...fake, api, call, seed, published, unpublished, urlChanged, log };
}

describe('createAdminApi: auth and routing', () => {
  it('is 401 with no actor or a malformed one, before routing', async () => {
    const { call } = setup();
    expect((await call('nobody', 'GET', '/articles/x')).status).toBe(401);
    expect((await call('nobody', 'GET', '/nowhere')).status).toBe(401);
    const api = createAdminApi({
      store: fakeStore().store,
      actor: () => ({ authorId: 'x', role: 'owner' }) as unknown as Actor,
    });
    const nameless = createAdminApi({
      store: fakeStore().store,
      actor: () => ({ authorId: '', role: 'editor' }),
    });
    expect(
      (await nameless.handle({ method: 'GET', path: '/articles/x', query: {}, headers: {} })).status
    ).toBe(401);
    const response = await api.handle({
      method: 'GET',
      path: '/articles/x',
      query: {},
      headers: {},
    });
    expect(response.status).toBe(401);
  });

  it('is 404 for an unknown route and 405 with Allow for a wrong method', async () => {
    const { call } = setup();
    expect((await call('ed', 'GET', '/terms')).status).toBe(404);
    expect((await call('ed', 'POST', '/articles//actions')).status).toBe(404);
    const wrong = await call('ed', 'PUT', '/articles/a1');
    expect(wrong.status).toBe(405);
    expect(wrong.response.headers['allow']).toBe('GET, PATCH, DELETE');
  });

  it('is 400 for a path that is not valid percent-encoding', async () => {
    const { call } = setup();
    expect((await call('ed', 'GET', '/articles/%E0%A4%A')).status).toBe(400);
  });

  it('serves under basePath only', async () => {
    const fake = fakeStore();
    const api = createAdminApi({ store: fake.store, actor: () => editor, basePath: '/admin/' });
    const get = (path: string) => api.handle({ method: 'GET', path, query: {}, headers: {} });
    expect((await get('/admin/articles/x')).status).toBe(404);
    expect(JSON.parse((await get('/admin/articles/x')).body ?? '')).toEqual({ error: 'not_found' });
    expect((await get('/articles/x')).status).toBe(404);
    expect((await get('/administrator/articles/x')).status).toBe(404);
    expect((await get('/adminarticles')).status).toBe(404);
    expect((await get('/admin')).status).toBe(404);
  });

  it('refuses bad options', () => {
    const store = fakeStore().store;
    expect(() => createAdminApi({ store, actor: () => editor, basePath: 'admin' })).toThrow(
      RangeError
    );
    expect(() => createAdminApi({ store, actor: () => editor, maxBodyBytes: 0 })).toThrow(
      RangeError
    );
    expect(() => createAdminApi({ store, actor: () => editor, maxBodyBytes: 1.5 })).toThrow(
      RangeError
    );
  });

  it('logs and answers 500 when the store throws', async () => {
    const store = {
      articles: { get: () => Promise.reject(new Error('boom')) },
    } as unknown as ContentStore;
    const log = vi.fn();
    const api = createAdminApi({ store, actor: () => editor, log });
    const response = await api.handle({
      method: 'GET',
      path: '/articles/x',
      query: {},
      headers: {},
    });
    expect(response.status).toBe(500);
    expect(response.body).not.toContain('boom');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('GET /articles/x failed: boom'));
  });
});

describe('createAdminApi: create', () => {
  it('creates a draft owned by the actor, with a generated id when none is given', async () => {
    const { call } = setup();
    const created = await call('co', 'POST', '/articles', article('a1'));
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      item: { id: 'a1', ownerId: 'co', status: 'draft' },
      rev: 1,
    });

    const { id: _id, ...noId } = article('a2');
    const generated = await call('co', 'POST', '/articles', noId);
    expect(generated.status).toBe(201);
    expect((generated.body['item'] as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('lets only an editor set another owner', async () => {
    const { call } = setup();
    expect(
      (await call('ed', 'POST', '/articles', { ...article('a1'), ownerId: 'au' })).body
    ).toMatchObject({
      item: { ownerId: 'au' },
    });
    const refused = await call('au', 'POST', '/articles', { ...article('a2'), ownerId: 'co' });
    expect(refused.status).toBe(403);
    expect(
      (await call('au', 'POST', '/articles', { ...article('a3'), ownerId: 'au' })).status
    ).toBe(201);
  });

  it.each(['status', 'scheduledFor', 'publishedAt', 'createdAt', 'updatedAt'])(
    'refuses %s on create and update',
    async (field) => {
      const { call, seed } = setup();
      const created = await call('ed', 'POST', '/articles', { ...article('a1'), [field]: NOW });
      expect(created.body['issues']).toEqual([expect.objectContaining({ path: [field] })]);
      const rev = await seed('a2', 'ed');
      const updated = await call('ed', 'PATCH', '/articles/a2', { rev, [field]: NOW });
      expect(updated.body['issues']).toEqual([expect.objectContaining({ path: [field] })]);
    }
  );

  it('refuses workflow fields and unknown fields with 422 issues', async () => {
    const { call } = setup();
    const refused = await call('ed', 'POST', '/articles', {
      ...article('a1'),
      status: 'published',
      publishedAt: NOW,
      colour: 'red',
    });
    expect(refused.status).toBe(422);
    expect(refused.body['issues']).toEqual([
      { path: ['status'], message: 'status is set by the workflow' },
      { path: ['publishedAt'], message: 'publishedAt is set by the workflow' },
      { path: ['colour'], message: 'colour is not a field' },
    ]);
  });

  it('is 422 with the schema issues for bad content, and drops nulls', async () => {
    const { call } = setup();
    const bad = await call('ed', 'POST', '/articles', { ...article('a1'), title: '' });
    expect(bad.status).toBe(422);
    expect(bad.body['error']).toBe('invalid');
    expect(bad.body['issues']).toEqual([expect.objectContaining({ path: ['title'] })]);
    const nulls = await call('ed', 'POST', '/articles', { ...article('a2'), excerpt: null });
    expect(nulls.status).toBe(201);
    expect(nulls.body['item']).not.toHaveProperty('excerpt');
  });

  it('is 409 for an id in use, and creates pages too', async () => {
    const { call } = setup();
    await call('ed', 'POST', '/articles', article('a1'));
    expect((await call('ed', 'POST', '/articles', article('a1'))).body).toEqual({
      error: 'exists',
    });
    const page = await call('ed', 'POST', '/pages', {
      id: 'p1',
      slug: 'about',
      title: 'About',
      body,
    });
    expect(page.status).toBe(201);
  });

  it('is 400 for bad JSON or a non-object body, and 413 over the cap', async () => {
    const { call } = setup();
    expect((await call('ed', 'POST', '/articles', undefined, { body: '{' })).status).toBe(400);
    expect((await call('ed', 'POST', '/articles', undefined, { body: '' })).status).toBe(400);
    expect((await call('ed', 'POST', '/articles', [1])).status).toBe(400);
    expect((await call('ed', 'POST', '/articles', null)).status).toBe(400);

    const small = createAdminApi({
      store: fakeStore().store,
      actor: () => editor,
      maxBodyBytes: 9,
    });
    const at = (text: string) =>
      small.handle({ method: 'POST', path: '/articles', query: {}, headers: {}, body: text });
    // 9 characters, 10 bytes.
    expect((await at('{"a":"é"}')).status).toBe(413);
    expect((await at('{"a":"e"}')).status).toBe(422);
  });
});

describe('createAdminApi: read', () => {
  it('gets an item with its rev, or 404', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    expect((await call('co', 'GET', '/articles/a1')).body).toMatchObject({
      item: { id: 'a1' },
      rev,
    });
    expect((await call('co', 'GET', '/articles/nope')).status).toBe(404);
    expect((await call('co', 'GET', '/pages/a1')).status).toBe(404);
  });

  it('lists several statuses and by author', async () => {
    const { call, seed, articles } = setup();
    await seed('a1', 'au', 'published');
    await seed('a2', 'au');
    await seed('a3', 'co', 'in_review');
    const ids = (response: { body: Record<string, unknown> }) =>
      (response.body['items'] as { item: { id: string } }[]).map(({ item }) => item.id).sort();
    const several = await call('co', 'GET', '/articles', undefined, {
      query: { status: 'draft,published' },
    });
    expect(several.status).toBe(200);
    expect(ids(several)).toEqual(['a1', 'a2']);
    const listSpy = vi.spyOn(articles, 'list');
    await call('co', 'GET', '/articles', undefined, { query: { status: 'draft' } });
    await call('co', 'GET', '/articles', undefined, { query: { status: 'draft,in_review' } });
    expect(listSpy.mock.calls.map(([status]) => status)).toEqual(['draft', ['draft', 'in_review']]);
    const byAuthor = vi.spyOn(articles, 'listByAuthor');
    const mine = await call('co', 'GET', '/articles', undefined, {
      query: { author: 'au-1', status: 'draft,in_review', limit: '5' },
    });
    expect(mine.status).toBe(200);
    expect(byAuthor).toHaveBeenLastCalledWith('au-1', {
      limit: 5,
      statuses: ['draft', 'in_review'],
    });
    await call('co', 'GET', '/articles', undefined, { query: { author: 'au-1' } });
    expect(byAuthor).toHaveBeenLastCalledWith('au-1', { statuses: undefined });
    for (const [path, query] of [
      ['/articles', { status: 'draft,live' }],
      ['/articles', { status: 'draft,' }],
      ['/articles', { author: '' }],
      ['/articles', { author: 'au-1', status: 'nope' }],
      ['/articles', { author: 'au-1', cursor: 'junk' }],
      ['/pages', { author: 'au-1' }],
    ] as const) {
      expect((await call('co', 'GET', path, undefined, { query })).status).toBe(400);
    }
  });

  it('lists by status, with limit and cursor checked', async () => {
    const { call, seed } = setup();
    await seed('a1', 'au', 'published');
    await seed('a2', 'au');
    const listed = await call('co', 'GET', '/articles', undefined, {
      query: { status: 'published' },
    });
    expect(listed.status).toBe(200);
    expect((listed.body['items'] as { item: { id: string } }[]).map(({ item }) => item.id)).toEqual(
      ['a1']
    );
    const limited = await call('co', 'GET', '/articles', undefined, {
      query: { status: 'draft', limit: '1', cursor: 'next' },
    });
    expect(limited.status).toBe(200);
    for (const query of [
      {},
      { status: 'live' },
      { status: 'draft', limit: '0' },
      { status: 'draft', limit: '101' },
      { status: 'draft', limit: '1.5' },
      { status: 'draft', cursor: 'junk' },
    ]) {
      expect((await call('co', 'GET', '/articles', undefined, { query })).status).toBe(400);
    }
  });
});

describe('createAdminApi: update', () => {
  it('updates with rev from the body or If-Match, and refuses a stale or missing one', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    const updated = await call('au', 'PATCH', '/articles/a1', { rev, title: 'New' });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ item: { title: 'New' }, rev: rev + 1 });
    expect((await call('au', 'PATCH', '/articles/a1', { rev, title: 'Old' })).body).toEqual({
      error: 'conflict',
    });
    const viaHeader = await call(
      'au',
      'PATCH',
      '/articles/a1',
      { title: 'Etag' },
      { headers: { 'if-match': `W/"${String(rev + 1)}"` } }
    );
    expect(viaHeader.status).toBe(200);
    expect((await call('au', 'PATCH', '/articles/a1', { title: 'x' })).status).toBe(428);
    for (const header of ['"3', '3"', 'W/', '""']) {
      expect(
        (
          await call(
            'au',
            'PATCH',
            '/articles/a1',
            { title: 'x' },
            { headers: { 'if-match': header } }
          )
        ).status
      ).toBe(400);
    }
    expect(viaHeader.response.headers['cache-control']).toBe('no-store');
    expect((await call('au', 'PATCH', '/articles/a1', { rev: 'two', title: 'x' })).status).toBe(
      400
    );
    expect((await call('au', 'PATCH', '/articles/a1', { rev: -1, title: 'x' })).status).toBe(400);
    expect(
      (await call('au', 'PATCH', '/articles/a1', { title: 'x' }, { headers: { 'if-match': '*' } }))
        .status
    ).toBe(400);
    expect((await call('au', 'PATCH', '/articles/nope', { rev: 1, title: 'x' })).status).toBe(404);
  });

  it('refuses workflow fields, id and ownerId, and clears a field given null', async () => {
    const { call, seed } = setup();
    let rev = await seed('a1', 'au');
    const refused = await call('ed', 'PATCH', '/articles/a1', {
      rev,
      status: 'published',
      ownerId: 'ed',
      id: 'b',
      scheduledFor: LATER,
    });
    expect(refused.status).toBe(422);
    expect((refused.body['issues'] as { path: string[] }[]).map((issue) => issue.path[0])).toEqual([
      'status',
      'ownerId',
      'id',
      'scheduledFor',
    ]);
    rev = (await call('ed', 'PATCH', '/articles/a1', { rev, excerpt: 'Short' })).body[
      'rev'
    ] as number;
    const cleared = await call('ed', 'PATCH', '/articles/a1', { rev, excerpt: null });
    expect(cleared.body['item']).not.toHaveProperty('excerpt');
  });

  it.each([
    ['co', 'co', 'draft', 200],
    ['co', 'co', 'in_review', 200],
    ['co', 'co', 'scheduled', 403],
    ['co', 'co', 'published', 403],
    ['co', 'au', 'draft', 403],
    ['au', 'au', 'published', 200],
    ['au', 'co', 'draft', 403],
    ['ed', 'co', 'published', 200],
  ])('lets %s edit an item of %s that is %s: %i', async (who, owner, status, expected) => {
    const { call, seed } = setup();
    const rev = await seed('a1', owner, status);
    expect((await call(who, 'PATCH', '/articles/a1', { rev, title: 'Changed' })).status).toBe(
      expected
    );
  });

  it('fires published for a change to a live item, and nothing for a draft', async () => {
    const { call, seed, published } = setup();
    const live = await seed('a1', 'au', 'published');
    await call('au', 'PATCH', '/articles/a1', { rev: live, title: 'Live change' });
    expect(published.mock.calls.map(([event]) => [event.kind, event.item.title])).toEqual([
      ['article', 'Live change'],
    ]);
    published.mockClear();
    const draft = await seed('a2', 'au');
    await call('au', 'PATCH', '/articles/a2', { rev: draft, title: 'Draft change' });
    expect(published).not.toHaveBeenCalled();
  });

  it.each(['draft', 'in_review', 'scheduled', 'archived'])(
    'fires nothing for an edit to an item that is %s',
    async (status) => {
      const urlFor = ({ item }: ContentItem) => `/${item.slug}`;
      const { call, seed, published, unpublished, urlChanged } = setup({ urlFor });
      const rev = await seed('a1', 'ed', status);
      const edited = await call('ed', 'PATCH', '/articles/a1', { rev, slug: 'moved' });
      expect(edited.status).toBe(200);
      expect([published, unpublished, urlChanged].map((fn) => fn.mock.calls.length)).toEqual([
        0, 0, 0,
      ]);
    }
  );

  it('fires urlChanged with the old URL when a live slug or page parent changes', async () => {
    const urlFor = ({ kind, item }: ContentItem) => `https://example.com/${kind}/${item.slug}`;
    const { call, seed, published, urlChanged } = setup({ urlFor });
    const rev = await seed('a1', 'au', 'published');
    await call('au', 'PATCH', '/articles/a1', { rev, slug: 'moved' });
    expect(urlChanged.mock.calls.map(([event, previous]) => [event.item.slug, previous])).toEqual([
      ['moved', 'https://example.com/article/a1'],
    ]);
    expect(published).not.toHaveBeenCalled();

    const page = await call('ed', 'POST', '/pages', {
      id: 'p1',
      slug: 'team',
      title: 'Team',
      body,
    });
    const live = await call('ed', 'POST', '/pages/p1/actions', {
      rev: page.body['rev'],
      action: { type: 'publish' },
    });
    urlChanged.mockClear();
    await call('ed', 'PATCH', '/pages/p1', { rev: live.body['rev'], parentId: 'about' });
    expect(urlChanged).toHaveBeenCalledTimes(1);
  });

  it('fires published instead of urlChanged without urlFor', async () => {
    const { call, seed, published, urlChanged } = setup();
    const rev = await seed('a1', 'au', 'published');
    await call('au', 'PATCH', '/articles/a1', { rev, slug: 'moved' });
    expect(urlChanged).not.toHaveBeenCalled();
    expect(published).toHaveBeenCalledTimes(1);
  });

  it('fires published for a move when there is urlFor but no urlChanged handler', async () => {
    const fake = fakeStore();
    const published = vi.fn((_item: ContentItem) => Promise.resolve());
    const api = createAdminApi({
      store: fake.store,
      actor: () => editor,
      clock: () => NOW,
      events: { published },
      urlFor: ({ item }) => `/${item.slug}`,
    });
    const send = async (method: string, path: string, payload: unknown) =>
      JSON.parse(
        (await api.handle({ method, path, query: {}, headers: {}, body: JSON.stringify(payload) }))
          .body ?? ''
      ) as { rev: number };
    const created = await send('POST', '/articles', article('a1'));
    const live = await send('POST', '/articles/a1/actions', {
      rev: created.rev,
      action: { type: 'publish' },
    });
    published.mockClear();
    await send('PATCH', '/articles/a1', { rev: live.rev, slug: 'moved' });
    expect(published).toHaveBeenCalledTimes(1);
  });

  it('keeps a move when urlFor throws: 200, logged, announced as published', async () => {
    const urlFor = vi.fn((_item: ContentItem): string => {
      throw new Error('no route');
    });
    const { call, seed, published, urlChanged, log } = setup({ urlFor });
    const rev = await seed('a1', 'au', 'published');
    const moved = await call('au', 'PATCH', '/articles/a1', { rev, slug: 'moved' });
    expect(moved).toMatchObject({ status: 200, body: { rev: rev + 1 } });
    expect(urlChanged).not.toHaveBeenCalled();
    expect(published).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('urlFor failed for article a1: no route')
    );
  });
});

describe('createAdminApi: actions', () => {
  it('applies an action and fires published on publish', async () => {
    const { call, seed, published } = setup();
    const rev = await seed('a1', 'au');
    const acted = await call('au', 'POST', '/articles/a1/actions', {
      rev,
      action: { type: 'publish' },
    });
    expect(acted.status).toBe(200);
    expect(acted.body).toMatchObject({ item: { status: 'published', publishedAt: NOW } });
    expect(published).toHaveBeenCalledTimes(1);
  });

  it('fires unpublished on unpublish and on archive from published, not from a draft', async () => {
    const { call, seed, unpublished } = setup();
    const a1 = await seed('a1', 'au', 'published');
    const a2 = await seed('a2', 'au', 'published');
    await call('au', 'POST', '/articles/a1/actions', { rev: a1, action: { type: 'unpublish' } });
    await call('au', 'POST', '/articles/a2/actions', { rev: a2, action: { type: 'archive' } });
    expect(unpublished.mock.calls.map(([event]) => event.item.id)).toEqual(['a1', 'a2']);
    unpublished.mockClear();
    const a3 = await seed('a3', 'au');
    await call('au', 'POST', '/articles/a3/actions', { rev: a3, action: { type: 'archive' } });
    const a4 = await seed('a4', 'au');
    await call('au', 'POST', '/articles/a4/actions', {
      rev: a4,
      action: { type: 'schedule', at: LATER },
    });
    expect(unpublished).not.toHaveBeenCalled();
  });

  it('maps workflow refusals and checks the action', async () => {
    const { call, seed, published } = setup();
    const rev = await seed('a1', 'co');
    expect(
      (await call('co', 'POST', '/articles/a1/actions', { rev, action: { type: 'publish' } })).body
    ).toEqual({ error: 'forbidden' });
    expect(
      (await call('co', 'POST', '/articles/a1/actions', { rev, action: { type: 'unpublish' } }))
        .status
    ).toBe(422);
    expect(
      (
        await call('ed', 'POST', '/articles/a1/actions', {
          rev,
          action: { type: 'schedule', at: NOW },
        })
      ).body
    ).toEqual({ error: 'invalid_schedule' });
    for (const action of [undefined, 'publish', {}, { type: 'delete' }, { type: 'schedule' }]) {
      expect(
        (await call('ed', 'POST', '/articles/a1/actions', { rev, action })).body
      ).toMatchObject({ error: 'invalid' });
    }
    expect(
      (
        await call('ed', 'POST', '/articles/a1/actions', {
          rev: rev + 1,
          action: { type: 'submit' },
        })
      ).status
    ).toBe(409);
    expect(
      (await call('ed', 'POST', '/articles/a1/actions', { action: { type: 'submit' } })).status
    ).toBe(428);
    expect(published).not.toHaveBeenCalled();
  });

  it('keeps the write when an event handler fails, and logs it', async () => {
    const fake = fakeStore();
    const log = vi.fn();
    const api = createAdminApi({
      store: fake.store,
      actor: () => editor,
      clock: () => NOW,
      events: { published: () => Promise.reject(new Error('ping failed')) },
      log,
    });
    const send = (method: string, path: string, payload: unknown) =>
      api.handle({ method, path, query: {}, headers: {}, body: JSON.stringify(payload) });
    const created = JSON.parse((await send('POST', '/articles', article('a1'))).body ?? '') as {
      rev: number;
    };
    const acted = await send('POST', '/articles/a1/actions', {
      rev: created.rev,
      action: { type: 'publish' },
    });
    expect(acted.status).toBe(200);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('ping failed'));
  });
});

describe('createAdminApi: history', () => {
  it('lists kept versions, newest first, with limit and cursor checked', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    const first = await call('au', 'PATCH', '/articles/a1', { rev, title: 'Second' });
    await call('au', 'PATCH', '/articles/a1', { rev: first.body['rev'], title: 'Third' });

    const listed = await call('co', 'GET', '/articles/a1/history');
    expect(listed.status).toBe(200);
    expect((listed.body['items'] as { rev: number; title: string }[]).map((e) => e.title)).toEqual([
      'Second',
      'a1',
    ]);
    expect(
      (await call('au', 'GET', '/articles/a1/history', undefined, { query: { limit: '1' } })).body
    ).toMatchObject({ items: [{ title: 'Second' }] });
    expect(
      (await call('au', 'GET', '/articles/a1/history', undefined, { query: { limit: '0' } })).status
    ).toBe(400);
    expect(
      (await call('au', 'GET', '/articles/a1/history', undefined, { query: { cursor: 'x' } }))
        .status
    ).toBe(400);
    expect((await call('au', 'GET', '/articles/gone/history')).body).toEqual({ items: [] });
  });

  it('gets one version, 404 when it is not kept and 400 for a rev that is not a number', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    await call('au', 'PATCH', '/articles/a1', { rev, title: 'Second' });
    const got = await call('au', 'GET', `/articles/a1/history/${String(rev)}`);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ rev, item: { title: 'a1' } });
    expect((await call('au', 'GET', '/articles/a1/history/9')).status).toBe(404);
    for (const bad of ['0', 'x', '1.5']) {
      expect((await call('au', 'GET', `/articles/a1/history/${bad}`)).status).toBe(400);
    }
  });

  it('restores a version as a new revision, for those who may edit it', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    const edited = await call('au', 'PATCH', '/articles/a1', { rev, title: 'Second' });
    const now = edited.body['rev'] as number;
    const path = `/articles/a1/history/${String(rev)}/restore`;

    expect((await call('co', 'POST', path, { rev: now })).status).toBe(403);
    expect((await call('au', 'POST', path, {})).status).toBe(428);
    expect((await call('au', 'POST', path, { rev: rev })).status).toBe(409);
    expect((await call('au', 'POST', '/articles/a1/history/9/restore', { rev: now })).status).toBe(
      404
    );
    expect((await call('au', 'POST', '/articles/a1/history/x/restore', { rev: now })).status).toBe(
      400
    );

    // If-Match alone, with no body.
    const restored = await call('au', 'POST', path, undefined, {
      headers: { 'if-match': `"${String(now)}"` },
    });
    expect(restored.status).toBe(200);
    expect(restored.body).toMatchObject({ rev: now + 1, item: { title: 'a1', status: 'draft' } });
    const listed = await call('au', 'GET', '/articles/a1/history');
    expect((listed.body['items'] as { title: string }[]).map((e) => e.title)).toEqual([
      'Second',
      'a1',
    ]);
  });

  it('announces a restore to a live item as an edit: published, or urlChanged for a move', async () => {
    const urlFor = ({ item }: ContentItem) => `/${item.slug}`;
    const { call, seed, published, urlChanged } = setup({ urlFor });
    const live = await seed('a1', 'au', 'published');
    const moved = await call('au', 'PATCH', '/articles/a1', { rev: live, slug: 'moved' });
    urlChanged.mockClear();

    const back = await call('au', 'POST', `/articles/a1/history/${String(live)}/restore`, {
      rev: moved.body['rev'],
    });
    expect(back.status).toBe(200);
    expect(urlChanged.mock.calls.map(([event, previous]) => [event.item.slug, previous])).toEqual([
      ['a1', '/moved'],
    ]);
    const again = await call('au', 'PATCH', '/articles/a1', {
      rev: back.body['rev'],
      title: 'Retitled',
    });
    published.mockClear();
    await call('au', 'POST', `/articles/a1/history/${String(back.body['rev'])}/restore`, {
      rev: again.body['rev'],
    });
    expect(published.mock.calls.map(([event]) => event.item.title)).toEqual(['a1']);
  });
});

describe('createAdminApi: working copy', () => {
  it('saves, reads and replaces the working copy, leaving the item as it is', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au', 'published');
    const path = '/articles/a1/working';

    expect((await call('au', 'GET', path)).status).toBe(404);
    const saved = await call('au', 'PUT', path, { rev, title: 'Draft', excerpt: null });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({
      changes: { title: 'Draft', excerpt: null },
      baseRev: rev,
      savedAt: NOW,
      savedBy: 'au',
      saveId: expect.any(String) as string,
    });
    await call('ed', 'PUT', path, { rev, title: 'Newer' });
    expect((await call('co', 'GET', path)).body).toMatchObject({
      changes: { title: 'Newer' },
      savedBy: 'ed',
    });
    expect((await call('au', 'GET', '/articles/a1')).body).toMatchObject({ item: { title: 'a1' } });
  });

  it('checks the body as PATCH does, needs a rev, and is for those who may edit', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au', 'published');
    const path = '/articles/a1/working';
    expect((await call('au', 'PUT', path, { title: 'No rev' })).status).toBe(428);
    const refused = await call('au', 'PUT', path, { rev, status: 'draft', ownerId: 'x', nope: 1 });
    expect(refused.status).toBe(422);
    expect((refused.body['issues'] as { path: string[] }[]).map((issue) => issue.path[0])).toEqual([
      'status',
      'ownerId',
      'nope',
    ]);
    // A contributor can't edit a published item, so can't keep a working copy of it.
    expect((await call('co', 'PUT', path, { rev, title: 'X' })).status).toBe(403);
    expect((await call('au', 'PUT', '/articles/gone/working', { rev: 1, title: 'X' })).status).toBe(
      404
    );
  });

  it('discards the working copy for those who may edit', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au', 'published');
    const path = '/articles/a1/working';
    await call('au', 'PUT', path, { rev, title: 'Draft' });
    const newer = await call('ed', 'PUT', path, { rev, title: 'Newer' });
    expect((await call('co', 'DELETE', path)).status).toBe(403);
    // Only the save named: a newer one stays.
    expect(
      (await call('au', 'DELETE', path, undefined, { query: { saveId: 'stale' } })).status
    ).toBe(409);
    expect(
      (
        await call('au', 'DELETE', path, undefined, {
          query: { saveId: String(newer.body['saveId']) },
        })
      ).status
    ).toBe(204);
    expect((await call('au', 'DELETE', path, undefined, { query: { saveId: '' } })).status).toBe(
      400
    );
    await call('au', 'PUT', path, { rev, title: 'Again' });
    expect((await call('au', 'DELETE', path)).status).toBe(204);
    expect((await call('au', 'GET', path)).status).toBe(404);
    expect((await call('au', 'DELETE', '/articles/gone/working')).status).toBe(404);
  });

  it('applies the copy as a PATCH, announcing a live change, and refuses a stale one', async () => {
    const urlFor = ({ item }: ContentItem) => `/${item.slug}`;
    const { call, seed, published, urlChanged } = setup({ urlFor });
    const rev = await seed('a1', 'au', 'published');
    await call('au', 'PUT', '/articles/a1/working', { rev, title: 'Draft', slug: 'moved' });

    expect((await call('co', 'POST', '/articles/a1/working/apply', { rev })).status).toBe(403);
    expect((await call('au', 'POST', '/articles/a1/working/apply', {})).status).toBe(428);
    expect(
      (await call('au', 'POST', '/articles/a1/working/apply', { rev, saveId: 7 })).status
    ).toBe(400);
    // Only the save the client saw.
    expect(
      (await call('au', 'POST', '/articles/a1/working/apply', { rev, saveId: 'unseen' })).status
    ).toBe(409);
    expect((await call('au', 'POST', '/articles/a1/working/apply', { rev: rev + 1 })).status).toBe(
      409
    );
    expect(
      (
        await call('au', 'POST', '/articles/a1/working/apply', undefined, {
          headers: { 'if-match': String(rev) },
          query: { saveId: '' },
        })
      ).status
    ).toBe(400);
    // The save the client read, beside If-Match.
    const { saveId } = (await call('au', 'GET', '/articles/a1/working')).body;
    const applied = await call('au', 'POST', '/articles/a1/working/apply', undefined, {
      headers: { 'if-match': String(rev) },
      query: { saveId: String(saveId) },
    });
    expect(applied.status).toBe(200);
    expect(applied.body).toMatchObject({ rev: rev + 1, item: { title: 'Draft', slug: 'moved' } });
    expect(urlChanged.mock.calls.map(([event, previous]) => [event.item.slug, previous])).toEqual([
      ['moved', '/a1'],
    ]);
    expect(published).not.toHaveBeenCalled();
    expect((await call('au', 'GET', '/articles/a1/working')).status).toBe(404);
    // Nothing left to apply.
    expect((await call('au', 'POST', '/articles/a1/working/apply', { rev: rev + 1 })).status).toBe(
      404
    );
  });

  it('refuses to apply a copy made from an older rev', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au');
    await call('au', 'PUT', '/articles/a1/working', { rev, title: 'Draft' });
    const edited = await call('au', 'PATCH', '/articles/a1', { rev, title: 'Other' });
    const now = edited.body['rev'] as number;
    expect((await call('au', 'POST', '/articles/a1/working/apply', { rev: now })).status).toBe(409);
  });
});

describe('createAdminApi: remove', () => {
  it.each([
    ['co', 'co', 'draft', 204],
    ['co', 'co', 'in_review', 403],
    ['au', 'au', 'archived', 403],
    ['au', 'co', 'draft', 403],
    ['ed', 'co', 'in_review', 204],
    ['ed', 'au', 'archived', 204],
    ['ed', 'au', 'published', 409],
    ['ed', 'au', 'scheduled', 409],
  ])('lets %s remove an item of %s that is %s: %i', async (who, owner, status, expected) => {
    const { call, seed, articles } = setup();
    const rev = await seed('a1', owner, status);
    const removed = await call(who, 'DELETE', '/articles/a1', undefined, {
      query: { rev: String(rev) },
    });
    expect(removed.status).toBe(expected);
    expect(articles.items.has('a1')).toBe(expected !== 204);
  });

  it('says why a live item stays, and needs a current rev', async () => {
    const { call, seed } = setup();
    const rev = await seed('a1', 'au', 'published');
    const live = await call('ed', 'DELETE', '/articles/a1', undefined, {
      query: { rev: String(rev) },
    });
    expect(live.body).toEqual({
      error: 'live',
      message: 'a published item must be unpublished first',
    });
    expect((await call('ed', 'DELETE', '/articles/a1')).status).toBe(428);
    expect(
      (await call('ed', 'DELETE', '/articles/a1', undefined, { query: { rev: String(rev - 1) } }))
        .status
    ).toBe(409);
    expect(
      (await call('ed', 'DELETE', '/articles/nope', undefined, { query: { rev: '1' } })).status
    ).toBe(404);
    expect(
      (
        await call('ed', 'DELETE', '/articles/a1', undefined, {
          headers: { 'if-match': String(rev) },
        })
      ).status
    ).toBe(409);
  });
});

/** The plan's error mapping, written out so the test doesn't read the table it checks. */
const EXPECTED_STATUS: Record<string, number> = {
  not_found: 404,
  conflict: 409,
  exists: 409,
  slug_taken: 409,
  in_use: 409,
  has_children: 409,
  forbidden: 403,
  invalid_transition: 422,
  invalid_schedule: 422,
  parent_missing: 422,
  parent_cycle: 422,
  too_deep: 422,
  self: 422,
  loop: 422,
  too_long: 422,
  too_many: 422,
  invalid: 422,
  term_missing: 422,
};

describe('ERROR_STATUS', () => {
  it("is the plan's mapping, entry for entry", () => {
    expect(ERROR_STATUS).toEqual(EXPECTED_STATUS);
  });

  it.each(Object.entries(EXPECTED_STATUS))('answers %s with %i', async (error, status) => {
    const failure =
      error === 'invalid'
        ? { ok: false, error, issues: [] }
        : error === 'term_missing'
          ? { ok: false, error, missing: [] }
          : { ok: false, error };
    const store = {
      articles: {
        get: () =>
          Promise.resolve({ item: { ...article('a1'), status: 'draft', ownerId: 'ed' }, rev: 1 }),
        update: () => Promise.resolve(failure),
      },
    } as unknown as ContentStore;
    const api = createAdminApi({ store, actor: () => editor });
    const response = await api.handle({
      method: 'PATCH',
      path: '/articles/a1',
      query: {},
      headers: {},
      body: '{"rev":1,"title":"x"}',
    });
    expect(response.status).toBe(status);
    expect(JSON.parse(response.body ?? '')).toMatchObject({ error });
  });

  it('maps every error to a 4xx', () => {
    expect(Object.values(ERROR_STATUS).every((status) => status >= 400 && status < 500)).toBe(true);
  });
});

describe('handler (payload format 2.0)', () => {
  function event(extra: Partial<HttpApiEvent> = {}): HttpApiEvent {
    return {
      rawPath: '/articles',
      rawQueryString: '',
      headers: { 'X-Actor': 'ed' },
      requestContext: { http: { method: 'post' } },
      ...extra,
    };
  }

  it('adapts a base64 body, mixed-case headers and the query, and returns a 2.0 result', async () => {
    const { api } = setup();
    const text = JSON.stringify({ ...article('e1'), id: 'é1' });
    const bytes = new TextEncoder().encode(text);
    const created = await api.handler(
      event({ body: btoa(String.fromCharCode(...bytes)), isBase64Encoded: true })
    );
    expect(created).toMatchObject({ statusCode: 201, isBase64Encoded: false });
    expect(created.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(JSON.parse(created.body)).toMatchObject({ item: { id: 'é1' } });

    const listed = await api.handler(
      event({
        rawQueryString: 'status=draft&status=published&limit=5',
        requestContext: { http: { method: 'GET' } },
      })
    );
    expect(listed.statusCode).toBe(200);
    expect((JSON.parse(listed.body) as { items: unknown[] }).items).toHaveLength(1);
  });

  it('passes the authorizer through to actor', async () => {
    const actor = vi.fn((request: AdminRequest) => {
      const claims = request.authorizer?.jwt?.claims;
      return claims?.['sub'] === 'ed' ? editor : undefined;
    });
    const api = createAdminApi({ store: fakeStore().store, actor });
    const result = await api.handler({
      rawPath: '/articles/x',
      requestContext: { http: { method: 'GET' }, authorizer: { jwt: { claims: { sub: 'ed' } } } },
    });
    expect(result.statusCode).toBe(404);
    expect(result.body).toBe('{"error":"not_found"}');
  });

  it('is 400 for a body that is not base64 or not UTF-8', async () => {
    const { api } = setup();
    expect((await api.handler(event({ body: '***', isBase64Encoded: true }))).statusCode).toBe(400);
    expect(
      (await api.handler(event({ body: btoa('{"title":"\xff"}'), isBase64Encoded: true })))
        .statusCode
    ).toBe(400);
  });

  it('answers a non-2.0 event with a logged 500 that leaks nothing', async () => {
    const log = vi.fn();
    const api = createAdminApi({ store: fakeStore().store, actor: () => editor, log });
    const result = await api.handler({
      path: '/articles',
      httpMethod: 'GET',
    } as unknown as HttpApiEvent);
    expect(result.statusCode).toBe(500);
    expect(result.body).toBe('{"error":"internal","message":"something went wrong"}');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not read the event'));
  });

  it('returns an empty body for 204', async () => {
    const { api, seed } = setup();
    const rev = await seed('a1', 'ed');
    const removed = await api.handler(
      event({
        rawPath: '/articles/a1',
        rawQueryString: `rev=${String(rev)}`,
        requestContext: { http: { method: 'DELETE' } },
      })
    );
    expect(removed).toEqual({
      statusCode: 204,
      headers: { 'cache-control': 'no-store' },
      body: '',
      isBase64Encoded: false,
    });
  });
});
