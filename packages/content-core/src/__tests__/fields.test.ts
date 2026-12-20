import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';
import type { Article, Fields, Page } from '../schemas.js';
import {
  MAX_FIELDS_BYTES,
  MAX_FIELDS_DEPTH,
  MIN_FIELDS_NUMBER,
  articleSchema,
  fieldsSchema,
  pageSchema,
} from '../schemas.js';

/** `depth` levels of objects, the innermost holding a string. */
function nested(depth: number): Record<string, unknown> {
  let value: unknown = 'deep';
  for (let i = 0; i < depth; i++) value = { next: value };
  return value as Record<string, unknown>;
}

function issues(value: unknown): { path: PropertyKey[]; message: string }[] {
  const parsed = fieldsSchema.safeParse(value);
  return parsed.success ? [] : parsed.error.issues.map(({ path, message }) => ({ path, message }));
}

const recipe = {
  servings: 4,
  vegetarian: true,
  notes: null,
  steps: ['Chop', 'Pickle', { text: 'Wait', minutes: 1440 }],
  image: { url: 'https://example.com/a.jpg', alt: '' },
};

describe('fieldsSchema', () => {
  it('accepts a JSON object and returns it as given', () => {
    const parsed = fieldsSchema.safeParse(recipe);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toBe(recipe);
  });

  it('accepts an empty object and one with a null prototype', () => {
    expect(issues({})).toEqual([]);
    expect(issues(Object.assign(Object.create(null) as object, { a: 1 }))).toEqual([]);
  });

  it('accepts a key left undefined, as an optional key in a host type is', () => {
    expect(issues({ a: undefined, b: { c: undefined } })).toEqual([]);
  });

  it.each([
    ['null', null],
    ['an array', [1, 2]],
    ['a string', 'text'],
    ['a number', 1],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
  ])('refuses %s at the top', (_name, value) => {
    expect(issues(value)).toEqual([{ path: [], message: 'Fields must be a JSON object' }]);
  });

  it.each([
    ['a function', () => 1],
    ['a symbol', Symbol('s')],
    ['a bigint', 1n],
    ['a Date', new Date(0)],
    ['an object with its own prototype', Object.create({ shared: 1 }) as object],
  ])('refuses %s inside, with its path', (_name, value) => {
    expect(issues({ list: [0, { bad: value }] })).toEqual([
      { path: ['list', 1, 'bad'], message: 'Must be a JSON value' },
    ]);
  });

  it('refuses an empty key, at the top or inside', () => {
    expect(issues({ '': 1 })).toEqual([{ path: [''], message: 'Keys must not be empty' }]);
    expect(issues({ a: [{ '': 1 }] })).toEqual([
      { path: ['a', 0, ''], message: 'Keys must not be empty' },
    ]);
  });

  it.each(['constructor', '__proto__'])('refuses the key %s, at the top or inside', (key) => {
    const top: unknown = JSON.parse(`{"${key}": 1}`);
    expect(issues(top)).toEqual([{ path: [key], message: `The key ${key} is not allowed` }]);
    const inside: unknown = JSON.parse(`{"a": {"b": {"${key}": {"name": "String"}}}}`);
    expect(issues(inside)).toEqual([
      { path: ['a', 'b', key], message: `The key ${key} is not allowed` },
    ]);
  });

  it('caps nesting at the 31 levels DynamoDB stores under fields', () => {
    expect(MAX_FIELDS_DEPTH).toBe(31);
  });

  it.each([NaN, Infinity, -Infinity])('refuses the number %s', (value) => {
    expect(issues({ n: value })).toEqual([{ path: ['n'], message: 'Numbers must be finite' }]);
  });

  it.each([
    Number.MAX_SAFE_INTEGER,
    -Number.MAX_SAFE_INTEGER,
    MIN_FIELDS_NUMBER,
    -MIN_FIELDS_NUMBER,
    0,
    -0,
    0.1,
  ])('accepts the number %s, which DynamoDB stores', (value) => {
    expect(issues({ n: value })).toEqual([]);
  });

  it.each([2 ** 53, -(2 ** 53), 1e20, 1.5e125])('refuses %s, past the safe integers', (value) => {
    expect(issues({ n: value })).toEqual([
      { path: ['n'], message: 'Numbers must be no larger than 9007199254740991' },
    ]);
  });

  it.each([1e-131, -1e-131, 1e-200, Number.MIN_VALUE])(
    'refuses %s, closer to zero than DynamoDB stores',
    (value) => {
      expect(issues({ n: value })).toEqual([
        { path: ['n'], message: 'Numbers must be 0 or at least 1e-130 in size' },
      ]);
    }
  );

  it('refuses undefined and holes in an array, which JSON would turn into null', () => {
    expect(issues({ list: [1, undefined] })).toEqual([
      { path: ['list', 1], message: 'Must be a JSON value' },
    ]);
    // eslint-disable-next-line no-sparse-arrays -- the hole is the point
    expect(issues({ list: [1, , 3] })).toEqual([
      { path: ['list', 1], message: 'Must be a JSON value' },
    ]);
  });

  it('accepts nesting at the depth cap and refuses one level more', () => {
    expect(issues(nested(MAX_FIELDS_DEPTH))).toEqual([]);
    const [issue] = issues(nested(MAX_FIELDS_DEPTH + 1));
    expect(issue?.message).toBe(`Fields are nested deeper than ${String(MAX_FIELDS_DEPTH)} levels`);
    expect(issue?.path).toHaveLength(MAX_FIELDS_DEPTH);
  });

  it('counts arrays toward the depth', () => {
    let value: unknown = 1;
    for (let i = 0; i < MAX_FIELDS_DEPTH; i++) value = [value];
    expect(issues({ a: value })).not.toEqual([]);
  });

  it('fails, without throwing, on a value nested 20,000 deep or one that refers to itself', () => {
    expect(issues(nested(20_000))).not.toEqual([]);
    const loop: Record<string, unknown> = {};
    loop['self'] = loop;
    expect(issues(loop)).not.toEqual([]);
  });

  it('accepts JSON of exactly the size cap and refuses one byte more', () => {
    // {"t":"..."} is 8 bytes around the text.
    const exact = { t: 'x'.repeat(MAX_FIELDS_BYTES - 8) };
    expect(JSON.stringify(exact)).toHaveLength(MAX_FIELDS_BYTES);
    expect(issues(exact)).toEqual([]);
    expect(issues({ t: 'x'.repeat(MAX_FIELDS_BYTES - 7) })).toEqual([
      { path: [], message: `Fields are larger than ${String(MAX_FIELDS_BYTES)} bytes` },
    ]);
  });

  it('measures the size in UTF-8 bytes, as DynamoDB does', () => {
    // é is 2 bytes and 🥒 is 4 (two UTF-16 units); 8 bytes of JSON around the text.
    const room = MAX_FIELDS_BYTES - 8;
    expect(issues({ t: 'é'.repeat(room / 2) })).toEqual([]);
    expect(issues({ t: 'é'.repeat(room / 2 + 1) })).not.toEqual([]);
    expect(issues({ t: '🥒'.repeat(room / 4) })).toEqual([]);
    expect(issues({ t: '🥒'.repeat(room / 4 + 1) })).not.toEqual([]);
    expect(issues({ t: 'ࠀ'.repeat(Math.floor(room / 3)) })).toEqual([]);
    expect(issues({ t: 'ࠀ'.repeat(Math.floor(room / 3) + 1) })).not.toEqual([]);
  });
});

describe('fields on articles and pages', () => {
  const draft = {
    id: 'a1',
    slug: 'a1',
    title: 'A',
    body: { type: 'doc', content: [] },
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    status: 'draft',
    ownerId: 'au-1',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
  };

  it('are optional', () => {
    expect(articleSchema.safeParse(draft).success).toBe(true);
    expect(articleSchema.safeParse({ ...draft, fields: recipe }).data?.fields).toEqual(recipe);
  });

  it('report issues under fields', () => {
    const parsed = articleSchema.safeParse({ ...draft, fields: { n: NaN } });
    expect(parsed.error?.issues.map(({ path }) => path)).toEqual([['fields', 'n']]);
    const page = { ...draft, authorIds: undefined, fields: [] };
    expect(pageSchema.safeParse(page).error?.issues.map(({ path }) => path)).toEqual([['fields']]);
  });
});

describe('Article<F> and Page<F>', () => {
  const _recipe = z.object({ servings: z.number(), note: z.string().optional() });
  type Recipe = z.infer<typeof _recipe>;
  type ArticleOut = z.output<typeof articleSchema>;
  type PageOut = z.output<typeof pageSchema>;

  it('default to the library schema types', () => {
    // Assignable both ways: the same type, written as an intersection.
    const articleIn = (item: ArticleOut): Article => item;
    const articleOut = (item: Article): ArticleOut => item;
    const pageIn = (item: PageOut): Page => item;
    const pageOut = (item: Page): PageOut => item;
    expectTypeOf(articleIn).returns.toEqualTypeOf<Article>();
    expectTypeOf(articleOut).returns.toEqualTypeOf<ArticleOut>();
    expectTypeOf(pageIn).returns.toEqualTypeOf<Page>();
    expectTypeOf(pageOut).returns.toEqualTypeOf<PageOut>();
    expectTypeOf<Article['fields']>().toEqualTypeOf<Fields | undefined>();
  });

  it('type fields from a host schema, optional keys included, and stay Articles', () => {
    expectTypeOf<Article<Recipe>['fields']>().toEqualTypeOf<Recipe | undefined>();
    // Assignability, as content-seo and content-tiptap rely on: they take the base types.
    const article = (item: Article<Recipe>): Article => item;
    const page = (item: Page<Recipe>): Page => item;
    expectTypeOf(article).returns.toEqualTypeOf<Article>();
    expectTypeOf(page).returns.toEqualTypeOf<Page>();
  });

  it('refuse a fields type that is not JSON', () => {
    // @ts-expect-error -- a Date doesn't survive JSON
    expectTypeOf<Article<{ at: Date }>>().not.toBeAny();
  });
});
