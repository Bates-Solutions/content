import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from 'vitest';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import { MAX_FIELDS_DEPTH, type Fields } from '@bates-solutions/content-core';
import type { ContentStore, NewArticle, NewPage } from '../index.js';
import { createContentStore } from '../index.js';
import { itemKey } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-20T12:00:00.000Z';
const T1 = '2026-12-20T13:00:00.000Z';

const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

const recipeSchema = z.object({
  servings: z.number().int().positive(),
  steps: z.array(z.string().min(1)).max(50),
  note: z.string().optional(),
});
type Recipe = z.infer<typeof recipeSchema>;

const contactSchema = z.object({ email: z.email() });
type Contact = z.infer<typeof contactSchema>;

const recipe: Recipe = { servings: 4, steps: ['Slice', 'Brine'] };

function article<F extends Fields>(id: string, fields?: F): NewArticle<F> {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
    ...(fields === undefined ? {} : { fields }),
  };
}

function page<F extends Fields>(id: string, fields?: F): NewPage<F> {
  return {
    id,
    slug: id,
    title: `Page ${id}`,
    body,
    ownerId: 'au-1',
    ...(fields === undefined ? {} : { fields }),
  };
}

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

async function withAuthor<S extends Pick<ContentStore, 'authors'>>(s: S): Promise<S> {
  await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  return s;
}

/** A store with schemas for both kinds, on a fresh prefix. */
function typedStore() {
  return withAuthor(
    createContentStore({
      client: documentClient(),
      tableName,
      prefix: `fields${String(++n)}`,
      fields: { article: recipeSchema, page: contactSchema },
    })
  );
}

function plainStore() {
  return withAuthor(
    createContentStore({ client: documentClient(), tableName, prefix: `plain${String(++n)}` })
  );
}

describe.skipIf(endpoint === undefined)('fields', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });

  afterAll(async () => {
    await drop();
  });

  it('types the repositories from the schemas', async () => {
    const s = await typedStore();
    expectTypeOf<Parameters<typeof s.articles.create>[0]>().toEqualTypeOf<NewArticle<Recipe>>();
    const got = await s.articles.get('none');
    expectTypeOf(got?.item.fields).toEqualTypeOf<Recipe | undefined>();
    const listed = await s.articles.listByTerm('author', 'au-1');
    expectTypeOf(listed.items[0]?.item.fields).toEqualTypeOf<Recipe | undefined>();
    expectTypeOf((await s.pages.get('none'))?.item.fields).toEqualTypeOf<Contact | undefined>();
    // Without schemas, the defaults are the library's types.
    const p = await plainStore();
    expectTypeOf((await p.articles.get('none'))?.item.fields).toEqualTypeOf<Fields | undefined>();
  });

  it('stores and returns fields on an article and a page', async () => {
    const s = await typedStore();
    const created = await s.articles.create(article('a1', recipe), T0);
    expect(created).toMatchObject({ ok: true, value: { item: { fields: recipe } } });
    expect((await s.articles.get('a1'))?.item.fields).toEqual(recipe);
    const contact = { email: 'hello@example.com' };
    expect(await s.pages.create(page('p1', contact), T0)).toMatchObject({ ok: true });
    expect((await s.pages.get('p1'))?.item.fields).toEqual(contact);
  });

  it('keeps an item without fields as it was', async () => {
    const s = await typedStore();
    const created = await s.articles.create(article('a1'), T0);
    expect(created.ok && 'fields' in created.value.item).toBe(false);
  });

  it('refuses fields the schema refuses, with paths under fields', async () => {
    const s = await typedStore();
    const result = await s.articles.create(article('a1', { servings: 0, steps: ['ok', ''] }), T0);
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    const paths = !result.ok && result.error === 'invalid' ? result.issues.map((i) => i.path) : [];
    expect(paths).toEqual(
      expect.arrayContaining([
        ['fields', 'servings'],
        ['fields', 'steps', 1],
      ])
    );
    expect(await s.articles.get('a1')).toBeUndefined();
  });

  it('checks a page with the page schema, not the article one', async () => {
    const s = await typedStore();
    const result = await s.pages.create(page('p1', recipe as unknown as Contact), T0);
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    expect(!result.ok && result.error === 'invalid' && result.issues[0]?.path).toEqual([
      'fields',
      'email',
    ]);
  });

  it('refuses non-JSON before the host schema sees it', async () => {
    const s = createContentStore({
      client: documentClient(),
      tableName,
      prefix: `loose${String(++n)}`,
      fields: { article: z.record(z.string(), z.unknown()) as z.ZodType<Fields> },
    });
    await withAuthor(s);
    const result = await s.articles.create(article('a1', { n: NaN }), T0);
    expect(result).toEqual({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', 'n'], message: 'Numbers must be finite' }],
    });
  });

  it('stores numbers at the edges of what DynamoDB takes, and refuses past them', async () => {
    const open = z.record(z.string(), z.number());
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `edges${String(++n)}`,
        fields: { article: open },
      })
    );
    const edges = { big: Number.MAX_SAFE_INTEGER, tiny: 1e-130, neg: -Number.MAX_SAFE_INTEGER };
    expect(await s.articles.create(article('a1', edges), T0)).toMatchObject({ ok: true });
    expect((await s.articles.get('a1'))?.item.fields).toEqual(edges);
    // Past the edges the write is refused, not thrown by the client or DynamoDB.
    await expect(s.articles.create(article('a2', { big: 2 ** 53 }), T0)).resolves.toMatchObject({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', 'big'] }],
    });
    await expect(s.articles.create(article('a3', { tiny: 1e-200 }), T0)).resolves.toMatchObject({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', 'tiny'] }],
    });
  });

  it('stores fields nested as deep as DynamoDB allows, and refuses one level more', async () => {
    // Any JSON object: fieldsSchema alone decides how deep it may go.
    const open = z.custom<Fields>();
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `deep${String(++n)}`,
        fields: { article: open },
      })
    );
    const nest = (depth: number): Fields => {
      let value: Fields = { leaf: 'x' };
      for (let i = 1; i < depth; i++) value = { a: value };
      return value;
    };
    const deepest = nest(MAX_FIELDS_DEPTH);
    expect(await s.articles.create(article('a1', deepest), T0)).toMatchObject({ ok: true });
    expect((await s.articles.get('a1'))?.item.fields).toEqual(deepest);
    await expect(
      s.articles.create(article('a2', nest(MAX_FIELDS_DEPTH + 1)), T0)
    ).resolves.toMatchObject({ ok: false, error: 'invalid' });
  });

  it('refuses an empty key instead of failing the write', async () => {
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `empty${String(++n)}`,
        fields: { article: z.record(z.string(), z.number()) },
      })
    );
    await expect(s.articles.create(article('a1', { '': 1 }), T0)).resolves.toEqual({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', ''], message: 'Keys must not be empty' }],
    });
  });

  /** The store types input as the schema output; a transform takes something else. */
  const asInput = (fields: { price: string }) => fields as unknown as { price: number };

  it('refuses a schema that refuses its own output, which would block later updates', async () => {
    const priced = z.object({ price: z.string().transform(Number) });
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `own${String(++n)}`,
        fields: { article: priced },
      })
    );
    const result = await s.articles.create(article('a1', asInput({ price: '12' })), T0);
    expect(result).toMatchObject({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', 'price'] }],
    });
    const message = !result.ok && result.error === 'invalid' ? result.issues[0]?.message : '';
    expect(message).toMatch(/^the fields schema refuses its own output/);
    // A schema that takes both forms stores the output and updates cleanly.
    const both = z.object({ price: z.union([z.number(), z.string().transform(Number)]) });
    const t = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `own${String(++n)}`,
        fields: { article: both },
      })
    );
    expect(await t.articles.create(article('a1', asInput({ price: '12' })), T0)).toMatchObject({
      ok: true,
      value: { item: { fields: { price: 12 } } },
    });
    expect(await t.articles.update('a1', 1, { title: 'Renamed' }, T1)).toMatchObject({ ok: true });
  });

  it('refuses a schema that changes its own output, which every update would repeat', async () => {
    const cents = z.object({ price: z.number().transform((x) => Math.round(x * 100)) });
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `scale${String(++n)}`,
        fields: { article: cents },
      })
    );
    await expect(s.articles.create(article('a1', { price: 12.5 }), T0)).resolves.toEqual({
      ok: false,
      error: 'invalid',
      issues: [
        {
          path: ['fields'],
          message:
            'the fields schema changes its own output, so every update would change it again',
        },
      ],
    });
  });

  it('refuses a constructor key instead of failing the write or storing something else', async () => {
    const s = await withAuthor(
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: `ctor${String(++n)}`,
        fields: { article: z.custom<Fields>() },
      })
    );
    const fields = JSON.parse('{"constructor": {"name": "String"}}') as Fields;
    await expect(s.articles.create(article('a1', fields), T0)).resolves.toEqual({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields', 'constructor'], message: 'The key constructor is not allowed' }],
    });
  });

  it('refuses a schema output that would not read back the same', async () => {
    const dated = z.object({ at: z.string() }).transform(({ at }) => ({ at: new Date(at) }));
    const s = createContentStore({
      client: documentClient(),
      tableName,
      prefix: `dated${String(++n)}`,
      fields: { article: dated as unknown as z.ZodType<Fields> },
    });
    await withAuthor(s);
    const result = await s.articles.create(article('a1', { at: T0 }), T0);
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
    const issue = !result.ok && result.error === 'invalid' ? result.issues[0] : undefined;
    expect(issue?.path).toEqual(['fields', 'at']);
    expect(issue?.message).toMatch(/^the fields schema returned a value that isn't stored as is/);
  });

  it('drops keys left undefined before writing', async () => {
    const s = await typedStore();
    const created = await s.articles.create(article('a1', { ...recipe, note: undefined }), T0);
    expect(created.ok && created.value.item.fields).toEqual(recipe);
    const raw = await documentClient().send(
      new GetCommand({ TableName: tableName, Key: itemKey(`fields${String(n)}`, 'article', 'a1') })
    );
    expect(raw.Item?.['fields']).toEqual(recipe);
  });

  it('refuses fields when no schema is configured', async () => {
    const s = await plainStore();
    expect(await s.articles.create(article('a1', recipe), T0)).toEqual({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['fields'], message: 'no fields schema is configured' }],
    });
    expect(await s.pages.create(page('p1', { email: 'a@example.com' }), T0)).toMatchObject({
      ok: false,
      error: 'invalid',
    });
    expect(await s.articles.create(article('a2'), T0)).toMatchObject({ ok: true });
  });

  it('replaces fields whole on update, keeps them when left out and clears them with undefined', async () => {
    const s = await typedStore();
    await s.articles.create(article('a1', { ...recipe, note: 'Crunchy' }), T0);

    const kept = await s.articles.update('a1', 1, { title: 'Renamed' }, T1);
    expect(kept.ok && kept.value.item.fields).toEqual({ ...recipe, note: 'Crunchy' });

    const replaced = await s.articles.update('a1', 2, { fields: { servings: 2, steps: [] } }, T1);
    expect(replaced.ok && replaced.value.item.fields).toEqual({ servings: 2, steps: [] });

    const cleared = await s.articles.update('a1', 3, { fields: undefined }, T1);
    expect(cleared.ok && 'fields' in cleared.value.item).toBe(false);
    expect((await s.articles.get('a1'))?.item.fields).toBeUndefined();
  });

  it('refuses an update that leaves stored fields the schema now refuses', async () => {
    const before = await typedStore();
    await before.articles.create(article('a1', recipe), T0);
    // The same items under a stricter schema, as after a careless schema change.
    const stricter = createContentStore({
      client: documentClient(),
      tableName,
      prefix: `fields${String(n)}`,
      fields: { article: recipeSchema.extend({ servings: z.number().min(10) }) },
    });
    expect((await stricter.articles.get('a1'))?.item.fields).toEqual(recipe);
    const result = await stricter.articles.update('a1', 1, { title: 'Renamed' }, T1);
    expect(result).toMatchObject({ ok: false, error: 'invalid' });
  });

  it('refuses fields as a key name', () => {
    expect(() =>
      createContentStore({
        client: documentClient(),
        tableName,
        prefix: 'x',
        keyNames: { gsi1sk: 'fields' },
      })
    ).toThrow(/fields/);
  });
});
