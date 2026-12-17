import type { Actor } from '@bates-solutions/content-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminApi, createAdminApi } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-16T12:00:00.000Z';
const body = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
const actors: Record<string, Actor> = {
  au: { authorId: 'au-1', role: 'author' },
  ed: { authorId: 'ed-1', role: 'editor' },
};

describe.skipIf(endpoint === undefined)('admin API terms and redirects (DynamoDB Local)', () => {
  let local: LocalStore;
  let api: AdminApi;

  beforeAll(async () => {
    local = await createLocalStore();
    api = createAdminApi({
      store: local.store,
      actor: (request) => actors[request.headers['x-actor'] ?? ''],
      clock: () => T0,
    });
  });

  afterAll(async () => {
    await local.drop();
  });

  async function call(
    who: string,
    method: string,
    path: string,
    payload?: unknown,
    query: Record<string, string> = {}
  ) {
    const response = await api.handle({
      method,
      path,
      query,
      headers: { 'x-actor': who },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const parsed = (response.body === undefined ? {} : JSON.parse(response.body)) as {
      rev?: number;
      item?: { to?: string; parentId?: string };
      items?: { item: { id?: string; from?: string } }[];
      error?: string;
      remaining?: boolean;
    };
    return { status: response.status, ...parsed };
  }

  const ids = (page: { items?: { item: { id?: string } }[] }) =>
    (page.items ?? []).map(({ item }) => item.id);

  it('builds and reshapes a category tree', async () => {
    const category = (id: string, parentId?: string) =>
      call('ed', 'POST', '/categories', { id, slug: id, name: id.toUpperCase(), parentId });
    expect((await category('food')).status).toBe(201);
    expect((await category('fruit', 'food')).status).toBe(201);
    expect((await category('apples', 'fruit')).status).toBe(201);
    expect((await category('veg', 'food')).status).toBe(201);
    expect(await category('pears', 'nope')).toMatchObject({
      status: 422,
      error: 'parent_missing',
    });

    expect(ids(await call('au', 'GET', '/categories/food/children'))).toEqual(['fruit', 'veg']);
    expect(ids(await call('au', 'GET', '/categories', undefined, { top: 'true' }))).toEqual([
      'food',
    ]);

    // Food under its own grandchild would be a cycle.
    expect(
      await call('ed', 'PATCH', '/categories/food', { rev: 1, parentId: 'apples' })
    ).toMatchObject({ status: 422, error: 'parent_cycle' });
    expect(await call('ed', 'DELETE', '/categories/fruit', undefined, { rev: '1' })).toMatchObject({
      status: 409,
      error: 'has_children',
    });

    // Apples moves to the top, then fruit, now a leaf, can go.
    const moved = await call('ed', 'PATCH', '/categories/apples', { rev: 1, parentId: null });
    expect(moved.status).toBe(200);
    expect(moved.item).not.toHaveProperty('parentId');
    expect(ids(await call('au', 'GET', '/categories', undefined, { top: 'true' }))).toEqual([
      'apples',
      'food',
    ]);
    expect((await call('ed', 'DELETE', '/categories/fruit', undefined, { rev: '1' })).status).toBe(
      204
    );
    expect(ids(await call('au', 'GET', '/categories/food/children'))).toEqual(['veg']);
  });

  it('refuses to remove a tag an article uses, until the article lets it go', async () => {
    expect(
      (await call('ed', 'POST', '/tags', { id: 'summer', slug: 'summer', name: 'Summer' })).status
    ).toBe(201);
    const article = await call('ed', 'POST', '/articles', {
      id: 'tagged',
      slug: 'tagged',
      title: 'Tagged',
      body,
      authorIds: ['au-1'],
      categoryIds: [],
      tagIds: ['summer'],
    });
    expect(article.status).toBe(201);
    expect(await call('ed', 'DELETE', '/tags/summer', undefined, { rev: '1' })).toMatchObject({
      status: 409,
      error: 'in_use',
    });
    expect((await call('ed', 'PATCH', '/articles/tagged', { rev: 1, tagIds: [] })).status).toBe(
      200
    );
    expect((await call('au', 'GET', '/tags/summer')).status).toBe(200);
    const tag = await call('au', 'GET', '/tags/summer');
    expect(
      (await call('ed', 'DELETE', '/tags/summer', undefined, { rev: String(tag.rev) })).status
    ).toBe(204);
  });

  it('keeps writes to editors', async () => {
    expect(
      (await call('au', 'POST', '/authors', { id: 'guest', slug: 'guest', name: 'Guest' })).status
    ).toBe(403);
    expect((await call('au', 'GET', '/authors/guest')).status).toBe(404);
    expect((await call('au', 'PUT', '/redirects', { from: '/x', to: '/y' })).status).toBe(403);
  });

  it('collapses a redirect chain and refuses a loop', async () => {
    expect((await call('ed', 'PUT', '/redirects', { from: '/a', to: '/b' })).status).toBe(201);
    const second = await call('ed', 'PUT', '/redirects', { from: '/b', to: '/c' });
    expect(second).toMatchObject({ status: 201, remaining: false });
    const a = await call('au', 'GET', '/redirects', undefined, { from: '/a' });
    expect(a.item?.to).toBe('/c');

    expect(await call('ed', 'PUT', '/redirects', { from: '/c', to: '/a' })).toMatchObject({
      status: 422,
      error: 'loop',
    });
    expect(await call('ed', 'PUT', '/redirects', { from: '/d', to: '/d' })).toMatchObject({
      status: 422,
      error: 'self',
    });
  });

  it('changes a redirect only over the rev read', async () => {
    expect((await call('ed', 'PUT', '/redirects', { from: '/old', to: '/new' })).status).toBe(201);
    expect(await call('ed', 'PUT', '/redirects', { from: '/old', to: '/newer' })).toMatchObject({
      status: 409,
      error: 'exists',
    });
    const changed = await call('ed', 'PUT', '/redirects', { from: '/old', to: '/newer', rev: 1 });
    expect(changed).toMatchObject({ status: 200, rev: 2 });
    expect(
      await call('ed', 'PUT', '/redirects', { from: '/old', to: '/newest', rev: 1 })
    ).toMatchObject({ status: 409, error: 'conflict' });
    expect(
      (await call('ed', 'DELETE', '/redirects', undefined, { from: '/old', rev: '2' })).status
    ).toBe(204);
    expect((await call('au', 'GET', '/redirects', undefined, { from: '/old' })).status).toBe(404);
  });
});
