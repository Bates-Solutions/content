import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NewArticle } from '../index.js';
import { createContentStore } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-20T12:00:00.000Z';
const T1 = '2026-12-20T13:00:00.000Z';
const LINK = 'https://news.example.com/story';

function article(id: string, externalUrl?: string): NewArticle {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body: { type: 'doc', content: [] },
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
    ...(externalUrl === undefined ? {} : { externalUrl }),
  };
}

describe.skipIf(endpoint === undefined)('link articles (DynamoDB Local)', () => {
  let tableName = '';
  let drop: () => Promise<void> = () => Promise.resolve();
  let n = 0;

  async function store() {
    const s = createContentStore({
      client: documentClient(),
      tableName,
      prefix: `links${String(++n)}`,
    });
    await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
    return s;
  }

  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });

  afterAll(async () => {
    await drop();
  });

  it('stores a link article with an empty body, lists it and resolves its slug', async () => {
    const s = await store();
    expect(await s.articles.create(article('a1', LINK), T0)).toMatchObject({
      ok: true,
      value: { item: { externalUrl: LINK } },
    });
    const published = await s.articles.act(
      'a1',
      1,
      { type: 'publish' },
      { authorId: 'au-1', role: 'editor' },
      T0
    );
    expect(published.ok).toBe(true);
    expect((await s.articles.resolveSlug('a1'))?.item.externalUrl).toBe(LINK);
    const listed = await s.articles.listByTerm('author', 'au-1');
    expect(listed.items.map(({ item }) => item.externalUrl)).toEqual([LINK]);
  });

  it('refuses an http link, and an update can set and clear one', async () => {
    const s = await store();
    expect(
      await s.articles.create(article('a1', 'http://news.example.com/story'), T0)
    ).toMatchObject({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['externalUrl'] }],
    });
    expect(await s.articles.create(article('a2'), T0)).toMatchObject({ ok: true });
    const set = await s.articles.update('a2', 1, { externalUrl: LINK }, T1);
    expect(set).toMatchObject({ ok: true, value: { item: { externalUrl: LINK } } });
    const cleared = await s.articles.update('a2', 2, { externalUrl: undefined }, T1);
    expect(cleared.ok).toBe(true);
    expect(cleared.ok && 'externalUrl' in cleared.value.item).toBe(false);
  });
});
