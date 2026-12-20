import type { Actor } from '@bates-solutions/content-core';
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import { type AdminApi, type ContentItem, createAdminApi, createPublishRunner } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-20T12:00:00.000Z';
const body = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
const editor: Actor = { authorId: 'au-1', role: 'editor' };

const recipeSchema = z.object({
  servings: z.number().int().positive(),
  steps: z.array(z.string()),
});
type Recipe = z.infer<typeof recipeSchema>;
const contactSchema = z.object({ email: z.email() });
type Contact = z.infer<typeof contactSchema>;

const recipe: Recipe = { servings: 4, steps: ['Slice', 'Brine'] };

function newArticle(id: string, fields?: unknown) {
  return {
    id,
    slug: id,
    title: id,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ...(fields === undefined ? {} : { fields }),
  };
}

interface Reply {
  status: number;
  rev: number;
  item: { fields?: unknown };
  error?: string;
  issues?: { path: PropertyKey[]; message: string }[];
}

function caller(api: AdminApi) {
  return async (method: string, path: string, payload?: unknown): Promise<Reply> => {
    const response = await api.handle({
      method,
      path,
      query: {},
      headers: {},
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const parsed = (response.body === undefined ? {} : JSON.parse(response.body)) as Omit<
      Reply,
      'status'
    >;
    return { status: response.status, ...parsed };
  };
}

describe.skipIf(endpoint === undefined)('fields through the admin API (DynamoDB Local)', () => {
  let typed: LocalStore<Recipe, Contact>;
  let plain: LocalStore;
  const published: ContentItem<Recipe, Contact>[] = [];
  let call: ReturnType<typeof caller>;

  beforeAll(async () => {
    typed = await createLocalStore({ article: recipeSchema, page: contactSchema });
    plain = await createLocalStore();
    const api = createAdminApi({
      store: typed.store,
      actor: () => editor,
      events: {
        published: (item) => {
          // The handler sees the host's types, from the store's schemas.
          expectTypeOf(item).toEqualTypeOf<ContentItem<Recipe, Contact>>();
          published.push(item);
          return Promise.resolve();
        },
      },
      clock: () => T0,
    });
    call = caller(api);
  });

  afterAll(async () => {
    await typed.drop();
    await plain.drop();
  });

  it('creates an article with fields, and refuses fields the schema refuses with their paths', async () => {
    const created = await call('POST', '/articles', newArticle('a1', recipe));
    expect(created).toMatchObject({ status: 201, item: { fields: recipe } });

    const refused = await call('POST', '/articles', newArticle('a2', { servings: -1, steps: [] }));
    expect(refused).toMatchObject({ status: 422, error: 'invalid' });
    expect(refused.issues?.map(({ path }) => path)).toEqual([['fields', 'servings']]);

    const page = await call('POST', '/pages', {
      id: 'p1',
      slug: 'p1',
      title: 'P',
      body,
      fields: recipe,
    });
    expect(page.issues?.map(({ path }) => path)).toEqual([['fields', 'email']]);
  });

  it('replaces fields on PATCH and clears them with null', async () => {
    const created = await call('POST', '/articles', newArticle('a3', recipe));
    const replaced = await call('PATCH', '/articles/a3', {
      rev: created.rev,
      fields: { servings: 1, steps: [] },
    });
    expect(replaced).toMatchObject({ status: 200, item: { fields: { servings: 1, steps: [] } } });

    const cleared = await call('PATCH', '/articles/a3', { rev: replaced.rev, fields: null });
    expect(cleared.status).toBe(200);
    expect(cleared.item).not.toHaveProperty('fields');
  });

  it('passes fields to the published event', async () => {
    const created = await call('POST', '/articles', newArticle('a4', recipe));
    const done = await call('POST', '/articles/a4/actions', {
      rev: created.rev,
      action: { type: 'publish' },
    });
    expect(done.status).toBe(200);
    const event = published.find(({ item }) => item.id === 'a4');
    expect(event?.kind === 'article' ? event.item.fields : undefined).toEqual(recipe);
  });

  it('types the publish runner from the store too', () => {
    createPublishRunner({
      store: typed.store,
      events: {
        published: (item) => {
          expectTypeOf(item).toEqualTypeOf<ContentItem<Recipe, Contact>>();
          return Promise.resolve();
        },
      },
    });
  });

  it('answers 422 for fields when the store has no schema', async () => {
    const api = createAdminApi({ store: plain.store, actor: () => editor, clock: () => T0 });
    const refused = await caller(api)('POST', '/articles', newArticle('a5', recipe));
    expect(refused).toMatchObject({
      status: 422,
      error: 'invalid',
      issues: [{ path: ['fields'], message: 'no fields schema is configured' }],
    });
  });
});
