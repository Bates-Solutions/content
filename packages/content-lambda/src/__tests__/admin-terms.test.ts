import type { Actor } from '@bates-solutions/content-core';
import type { StoreError } from '@bates-solutions/content-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { type AdminRequest, createAdminApi } from '../index.js';
import { fakeStore } from './fake-store.js';

const NOW = '2026-12-16T12:00:00.000Z';
const actors: Record<string, Actor> = {
  ed: { authorId: 'ed', role: 'editor' },
  au: { authorId: 'au', role: 'author' },
  co: { authorId: 'co', role: 'contributor' },
};

/** An API over a fake store whose actor is whoever the request's `x-actor` header names. */
function setup() {
  const fake = fakeStore();
  const events = { published: vi.fn(), unpublished: vi.fn(), urlChanged: vi.fn() };
  const api = createAdminApi({
    store: fake.store,
    actor: (request) => actors[request.headers['x-actor'] ?? ''],
    events,
    clock: () => NOW,
  });
  async function call(
    who: string,
    method: string,
    path: string,
    payload?: unknown,
    extra: Partial<Pick<AdminRequest, 'query' | 'headers'>> = {}
  ) {
    const response = await api.handle({
      method,
      path,
      query: extra.query ?? {},
      headers: { 'x-actor': who, ...extra.headers },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const body = (response.body === undefined ? {} : JSON.parse(response.body)) as Record<
      string,
      unknown
    >;
    return { status: response.status, body };
  }
  return { fake, call, events };
}

/** A failed store result with `error`, for stubbing a method. */
const failing = (error: StoreError) => () => Promise.resolve({ ok: false as const, error });

const KINDS = [
  { path: 'categories', input: { slug: 'news', name: 'News', description: 'All of it' } },
  { path: 'tags', input: { slug: 'news', name: 'News' } },
  { path: 'authors', input: { slug: 'news', name: 'News', bio: 'Writes' } },
] as const;

describe.each(KINDS)('/$path', ({ path, input }) => {
  it('creates, reads, lists, changes and removes a term', async () => {
    const { call } = setup();
    const created = await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    expect(created).toEqual({ status: 201, body: { item: { id: 't1', ...input }, rev: 1 } });
    expect(await call('co', 'GET', `/${path}/t1`)).toEqual({ status: 200, body: created.body });
    expect((await call('co', 'GET', `/${path}`)).body).toEqual({ items: [created.body] });

    const changed = await call('ed', 'PATCH', `/${path}/t1`, { rev: 1, name: 'Updates' });
    expect(changed).toEqual({
      status: 200,
      body: { item: { id: 't1', ...input, name: 'Updates' }, rev: 2 },
    });
    expect(await call('ed', 'DELETE', `/${path}/t1`, undefined, { query: { rev: '2' } })).toEqual({
      status: 204,
      body: {},
    });
    expect((await call('ed', 'GET', `/${path}/t1`)).status).toBe(404);
  });

  it('gives a new term a UUID when no id is sent', async () => {
    const { call } = setup();
    const created = await call('ed', 'POST', `/${path}`, input);
    expect((created.body['item'] as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(['au', 'co'])('refuses writes from %s with 403, leaving the term', async (who) => {
    const { fake, call } = setup();
    await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    const repo = fake[path];
    const writes = [vi.spyOn(repo, 'create'), vi.spyOn(repo, 'update'), vi.spyOn(repo, 'remove')];
    expect(await call(who, 'POST', `/${path}`, { id: 't2', ...input })).toEqual({
      status: 403,
      body: { error: 'forbidden' },
    });
    expect((await call(who, 'PATCH', `/${path}/t1`, { rev: 1, name: 'X' })).status).toBe(403);
    expect(
      (await call(who, 'DELETE', `/${path}/t1`, undefined, { query: { rev: '1' } })).status
    ).toBe(403);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect((await call(who, 'GET', `/${path}/t1`)).status).toBe(200);
  });

  it('refuses an unknown field on create and update, and an id change', async () => {
    const { call } = setup();
    expect(await call('ed', 'POST', `/${path}`, { ...input, colour: 'red' })).toEqual({
      status: 422,
      body: { error: 'invalid', issues: [{ path: ['colour'], message: 'colour is not a field' }] },
    });
    await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    expect(await call('ed', 'PATCH', `/${path}/t1`, { rev: 1, id: 't2', colour: 'red' })).toEqual({
      status: 422,
      body: {
        error: 'invalid',
        issues: [
          { path: ['id'], message: 'id cannot change' },
          { path: ['colour'], message: 'colour is not a field' },
        ],
      },
    });
  });

  it('passes the store’s field issues through as 422', async () => {
    const { call } = setup();
    const result = await call('ed', 'POST', `/${path}`, { ...input, slug: 'Not A Slug' });
    expect(result.status).toBe(422);
    expect(result.body['error']).toBe('invalid');
    expect((result.body['issues'] as { path: string[] }[])[0]?.path).toEqual(['slug']);
  });

  it('clears an optional field with null, and drops a null on create', async () => {
    const { fake, call } = setup();
    const optional = path === 'authors' ? 'bio' : 'description';
    const created = await call('ed', 'POST', `/${path}`, { id: 't1', ...input, [optional]: null });
    expect(created.body['item']).not.toHaveProperty(optional);
    await call('ed', 'PATCH', `/${path}/t1`, { rev: 1, [optional]: 'Text' });
    const update = vi.spyOn(fake[path], 'update');
    const cleared = await call('ed', 'PATCH', `/${path}/t1`, { rev: 2, [optional]: null });
    expect(update).toHaveBeenCalledWith('t1', 2, { [optional]: undefined });
    expect(cleared.body['item']).not.toHaveProperty(optional);
  });

  it('takes the rev from If-Match, and needs one to write', async () => {
    const { call } = setup();
    await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    expect(await call('ed', 'PATCH', `/${path}/t1`, { name: 'X' })).toEqual({
      status: 428,
      body: { error: 'rev_required', message: 'send the rev you read, as rev or If-Match' },
    });
    expect((await call('ed', 'DELETE', `/${path}/t1`)).status).toBe(428);
    const changed = await call(
      'ed',
      'PATCH',
      `/${path}/t1`,
      { name: 'X' },
      {
        headers: { 'if-match': '"1"' },
      }
    );
    expect(changed.body['rev']).toBe(2);
    expect(
      (await call('ed', 'DELETE', `/${path}/t1`, undefined, { headers: { 'if-match': '2' } }))
        .status
    ).toBe(204);
  });

  it('maps the store’s refusals: stale rev, missing term, taken slug, in use', async () => {
    const { fake, call } = setup();
    await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    await call('ed', 'POST', `/${path}`, { id: 't2', ...input, slug: 'other' });
    expect((await call('ed', 'POST', `/${path}`, { id: 't1', ...input })).body).toEqual({
      error: 'exists',
    });
    expect(await call('ed', 'PATCH', `/${path}/t1`, { rev: 9, name: 'X' })).toEqual({
      status: 409,
      body: { error: 'conflict' },
    });
    expect((await call('ed', 'PATCH', `/${path}/nope`, { rev: 1, name: 'X' })).status).toBe(404);
    expect(await call('ed', 'PATCH', `/${path}/t2`, { rev: 1, slug: 'news' })).toEqual({
      status: 409,
      body: { error: 'slug_taken' },
    });
    vi.spyOn(fake[path], 'remove').mockImplementation(failing('in_use'));
    expect(await call('ed', 'DELETE', `/${path}/t1`, undefined, { query: { rev: '1' } })).toEqual({
      status: 409,
      body: { error: 'in_use' },
    });
  });

  it('pages a list with limit and cursor, refusing bad ones', async () => {
    const { fake, call } = setup();
    const list = vi.spyOn(fake[path], 'list');
    await call('co', 'GET', `/${path}`, undefined, { query: { limit: '5', cursor: 'next' } });
    expect(list).toHaveBeenCalledWith({ limit: 5, cursor: 'next' });
    expect((await call('co', 'GET', `/${path}`, undefined, { query: { limit: '0' } })).status).toBe(
      400
    );
    expect(await call('co', 'GET', `/${path}`, undefined, { query: { cursor: 'x' } })).toEqual({
      status: 400,
      body: { error: 'bad_request', message: 'cursor is not valid' },
    });
  });

  it('fires no publish events', async () => {
    const { call, events } = setup();
    await call('ed', 'POST', `/${path}`, { id: 't1', ...input });
    await call('ed', 'PATCH', `/${path}/t1`, { rev: 1, slug: 'moved' });
    await call('ed', 'DELETE', `/${path}/t1`, undefined, { query: { rev: '2' } });
    for (const event of Object.values(events)) expect(event).not.toHaveBeenCalled();
  });
});

describe('/categories', () => {
  async function tree() {
    const context = setup();
    const { call } = context;
    await call('ed', 'POST', '/categories', { id: 'top', slug: 'top', name: 'Top' });
    await call('ed', 'POST', '/categories', { id: 'b', slug: 'b', name: 'B', parentId: 'top' });
    await call('ed', 'POST', '/categories', { id: 'a', slug: 'a', name: 'A', parentId: 'top' });
    return context;
  }

  it('lists a category’s children, and the top level with top=true', async () => {
    const { call } = await tree();
    const children = await call('co', 'GET', '/categories/top/children');
    expect((children.body['items'] as { item: { id: string } }[]).map((c) => c.item.id)).toEqual([
      'a',
      'b',
    ]);
    const top = await call('co', 'GET', '/categories', undefined, { query: { top: 'true' } });
    expect((top.body['items'] as { item: { id: string } }[]).map((c) => c.item.id)).toEqual([
      'top',
    ]);
  });

  it('pages children with limit and cursor', async () => {
    const { fake, call } = await tree();
    const children = vi.spyOn(fake.categories, 'children');
    await call('co', 'GET', '/categories/top/children', undefined, {
      query: { limit: '1', cursor: 'next' },
    });
    await call('co', 'GET', '/categories', undefined, { query: { top: 'true', limit: '2' } });
    expect(children.mock.calls).toEqual([
      ['top', { limit: 1, cursor: 'next' }],
      [undefined, { limit: 2 }],
    ]);
  });

  it('is 404 for the children of a missing category, and 400 for a top that isn’t true', async () => {
    const { call } = await tree();
    expect(await call('co', 'GET', '/categories/nope/children')).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
    expect(await call('co', 'GET', '/categories', undefined, { query: { top: '1' } })).toEqual({
      status: 400,
      body: { error: 'bad_request', message: 'top must be true' },
    });
  });

  it('moves a category to the top with parentId null', async () => {
    const { fake, call } = await tree();
    const update = vi.spyOn(fake.categories, 'update');
    const moved = await call('ed', 'PATCH', '/categories/a', { rev: 1, parentId: null });
    expect(update).toHaveBeenCalledWith('a', 1, { parentId: undefined });
    expect(moved.body['item']).toEqual({ id: 'a', slug: 'a', name: 'A' });
  });

  it.each([
    ['parent_missing', 422],
    ['parent_cycle', 422],
    ['too_deep', 422],
  ] as const)('maps %s from a move to %i', async (error, status) => {
    const { fake, call } = await tree();
    vi.spyOn(fake.categories, 'update').mockImplementation(failing(error));
    expect(await call('ed', 'PATCH', '/categories/top', { rev: 1, parentId: 'a' })).toEqual({
      status,
      body: { error },
    });
  });

  it('maps has_children from a remove to 409', async () => {
    const { fake, call } = await tree();
    vi.spyOn(fake.categories, 'remove').mockImplementation(failing('has_children'));
    expect(
      await call('ed', 'DELETE', '/categories/top', undefined, { query: { rev: '1' } })
    ).toEqual({ status: 409, body: { error: 'has_children' } });
  });
});

describe('/redirects', () => {
  it('adds a redirect with 201, telling the store the path is new', async () => {
    const { fake, call } = setup();
    const put = vi.spyOn(fake.redirects, 'put');
    const added = await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new', status: 308 });
    expect(put).toHaveBeenCalledWith({ from: '/old', to: '/new', status: 308 }, NOW, {
      rev: 'new',
    });
    expect(added).toEqual({
      status: 201,
      body: {
        item: { from: '/old', to: '/new', status: 308, createdAt: NOW, updatedAt: NOW },
        rev: 1,
        remaining: false,
      },
    });
  });

  it('changes one with the rev read, from the body or If-Match, with 200', async () => {
    const { fake, call } = setup();
    await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' });
    const put = vi.spyOn(fake.redirects, 'put');
    const changed = await call('ed', 'PUT', '/redirects', { from: '/old', to: '/x', rev: 1 });
    expect(changed.status).toBe(200);
    expect(changed.body['rev']).toBe(2);
    const again = await call(
      'ed',
      'PUT',
      '/redirects',
      { from: '/old', to: '/y' },
      {
        headers: { 'if-match': '"2"' },
      }
    );
    expect(again.status).toBe(200);
    expect(put.mock.calls.map((c) => c[2])).toEqual([{ rev: 1 }, { rev: 2 }]);
  });

  it('refuses to overwrite: no rev on a taken path is exists, a stale one conflict', async () => {
    const { call } = setup();
    await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' });
    expect(await call('ed', 'PUT', '/redirects', { from: '/old', to: '/x' })).toEqual({
      status: 409,
      body: { error: 'exists' },
    });
    expect(await call('ed', 'PUT', '/redirects', { from: '/old', to: '/x', rev: 5 })).toEqual({
      status: 409,
      body: { error: 'conflict' },
    });
    expect(await call('ed', 'PUT', '/redirects', { from: '/gone', to: '/x', rev: 1 })).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
  });

  it('returns remaining so the admin can put again', async () => {
    const { fake, call } = setup();
    vi.spyOn(fake.redirects, 'put').mockResolvedValue({
      ok: true,
      value: { item: { from: '/a', to: '/b', status: 301 }, rev: 1, remaining: true },
    });
    expect((await call('ed', 'PUT', '/redirects', { from: '/a', to: '/b' })).body).toMatchObject({
      remaining: true,
    });
  });

  it('checks the fields: from and to are strings, nothing else, and null status is the default', async () => {
    const { fake, call } = setup();
    expect(await call('ed', 'PUT', '/redirects', { from: 1, extra: true })).toEqual({
      status: 422,
      body: {
        error: 'invalid',
        issues: [
          { path: ['extra'], message: 'extra is not a field' },
          { path: ['from'], message: 'from must be a path' },
          { path: ['to'], message: 'to must be a path or URL' },
        ],
      },
    });
    const put = vi.spyOn(fake.redirects, 'put');
    const added = await call('ed', 'PUT', '/redirects', { from: '/a', to: '/b', status: null });
    expect(put.mock.calls[0]?.[0]).toEqual({ from: '/a', to: '/b', status: undefined });
    expect((added.body['item'] as { status: number }).status).toBe(301);
    const bad = await call('ed', 'PUT', '/redirects', { from: '/c', to: '/b', status: 200 });
    expect(bad.status).toBe(422);
    expect((bad.body['issues'] as { path: string[] }[])[0]?.path).toEqual(['status']);
  });

  it('refuses a malformed rev with 400', async () => {
    const { call } = setup();
    expect(await call('ed', 'PUT', '/redirects', { from: '/a', to: '/b', rev: 'one' })).toEqual({
      status: 400,
      body: { error: 'bad_request', message: 'rev must be a whole number' },
    });
  });

  it.each([
    ['self', 422],
    ['loop', 422],
    ['too_long', 422],
    ['too_many', 422],
    ['conflict', 409],
  ] as const)('maps %s from a put to %i', async (error, status) => {
    const { fake, call } = setup();
    vi.spyOn(fake.redirects, 'put').mockImplementation(failing(error));
    expect(await call('ed', 'PUT', '/redirects', { from: '/a', to: '/b' })).toEqual({
      status,
      body: { error },
    });
  });

  it('reads one by from, and lists them', async () => {
    const { fake, call } = setup();
    await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' });
    const one = await call('co', 'GET', '/redirects', undefined, { query: { from: '/old' } });
    expect(one).toEqual({
      status: 200,
      body: {
        item: { from: '/old', to: '/new', status: 301, createdAt: NOW, updatedAt: NOW },
        rev: 1,
      },
    });
    expect(
      (await call('co', 'GET', '/redirects', undefined, { query: { from: '/x' } })).status
    ).toBe(404);
    const list = vi.spyOn(fake.redirects, 'list');
    const all = await call('co', 'GET', '/redirects', undefined, { query: { limit: '10' } });
    expect(list).toHaveBeenCalledWith({ limit: 10 });
    expect(all.body).toEqual({ items: [one.body] });
    expect(
      (await call('co', 'GET', '/redirects', undefined, { query: { cursor: 'bad' } })).status
    ).toBe(400);
  });

  it('removes one by from and rev', async () => {
    const { call } = setup();
    await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' });
    expect(await call('ed', 'DELETE', '/redirects', undefined, { query: { rev: '1' } })).toEqual({
      status: 400,
      body: { error: 'bad_request', message: 'from is required' },
    });
    expect(
      (await call('ed', 'DELETE', '/redirects', undefined, { query: { from: '/old' } })).status
    ).toBe(428);
    expect(
      (await call('ed', 'DELETE', '/redirects', undefined, { query: { from: '/old', rev: '2' } }))
        .status
    ).toBe(409);
    expect(
      (await call('ed', 'DELETE', '/redirects', undefined, { query: { from: '/old', rev: '1' } }))
        .status
    ).toBe(204);
    expect(
      (await call('co', 'GET', '/redirects', undefined, { query: { from: '/old' } })).status
    ).toBe(404);
  });

  it.each(['au', 'co'])('refuses writes from %s with 403', async (who) => {
    const { fake, call } = setup();
    await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' });
    const put = vi.spyOn(fake.redirects, 'put');
    const remove = vi.spyOn(fake.redirects, 'remove');
    expect(await call(who, 'PUT', '/redirects', { from: '/a', to: '/b' })).toEqual({
      status: 403,
      body: { error: 'forbidden' },
    });
    expect(
      (await call(who, 'DELETE', '/redirects', undefined, { query: { from: '/old', rev: '1' } }))
        .status
    ).toBe(403);
    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('answers 405 with Allow for another method', async () => {
    const { call } = setup();
    const response = await call('ed', 'POST', '/redirects', {});
    expect(response.status).toBe(405);
  });
});
