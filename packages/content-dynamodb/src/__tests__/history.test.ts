import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';
import type { Actor, Fields } from '@bates-solutions/content-core';
import type { ContentStore, NewArticle, NewPage } from '../index.js';
import { createContentStore } from '../index.js';
import { DEFAULT_KEY_NAMES, historyPartition } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-20T10:00:00.000Z';
const T1 = '2026-12-20T11:00:00.000Z';
const T2 = '2026-12-20T12:00:00.000Z';
const T3 = '2026-12-20T13:00:00.000Z';
const T4 = '2026-12-20T14:00:00.000Z';

const author: Actor = { authorId: 'au-1', role: 'author' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

function article(id: string, more: Partial<NewArticle> = {}): NewArticle {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
    ...more,
  };
}

function page(id: string, slug: string): NewPage {
  return { id, slug, title: `Page ${id}`, body, ownerId: 'au-1' };
}

/** A store on `prefix` (a fresh one by default) keeping `keep` versions, holding author au-1 and tags t1 and t2. */
async function store(
  keep?: number,
  prefix = `history${String(++n)}`,
  more: { fields?: { article?: z.ZodType<Fields> } } = {}
): Promise<ContentStore> {
  const s = createContentStore({
    client: documentClient(),
    tableName,
    prefix,
    ...(keep === undefined ? {} : { history: { keep } }),
    ...more,
  });
  if ((await s.authors.get('au-1')) === undefined) {
    await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
    await s.tags.create({ id: 't1', slug: 't1', name: 'One' });
    await s.tags.create({ id: 't2', slug: 't2', name: 'Two' });
  }
  return s;
}

/** Updates the title `times` times, from rev 1, an hour apart from T0. */
async function retitle(s: ContentStore, id: string, times: number): Promise<void> {
  for (let i = 1; i <= times; i += 1) {
    const at = new Date(Date.parse(T0) + i * 3600_000).toISOString();
    const result = await s.articles.update(id, i, { title: `Title ${String(i + 1)}` }, at);
    expect(result.ok).toBe(true);
  }
}

/** The revs of every version record in an article's history partition, read straight from the table. */
async function kept(prefix: string, id: string, kind: 'article' | 'page' = 'article') {
  const out = await documentClient().send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeNames: { '#pk': DEFAULT_KEY_NAMES.pk },
      ExpressionAttributeValues: { ':pk': historyPartition(prefix, kind, id) },
      ConsistentRead: true,
    })
  );
  return (out.Items ?? []).map((rec) => Number(rec['rev']));
}

describe.skipIf(endpoint === undefined)('item history (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  it('refuses a keep that is not a whole number from 0 to 50', () => {
    for (const keep of [-1, 51, 2.5, Number.NaN]) {
      expect(() =>
        createContentStore({
          client: documentClient(),
          tableName,
          prefix: 'refused',
          history: { keep },
        })
      ).toThrow(RangeError);
    }
  });

  it('keeps the version an update replaces, newest first and without the body', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 2);

    expect(await s.articles.history('a1')).toEqual({
      items: [
        { rev: 2, updatedAt: T1, title: 'Title 2', slug: 'a1', status: 'draft' },
        { rev: 1, updatedAt: T0, title: 'Title a1', slug: 'a1', status: 'draft' },
      ],
    });
    const first = await s.articles.historyAt('a1', 1);
    expect(first?.rev).toBe(1);
    expect(first?.item).toMatchObject({ id: 'a1', title: 'Title a1', body, updatedAt: T0 });
    expect(first?.item).not.toHaveProperty('incarnation');
    expect(first?.item).not.toHaveProperty('kind');
    expect(await s.articles.historyAt('a1', 3)).toBeUndefined();
    expect(await s.articles.historyAt('a1', 0)).toBeUndefined();
  });

  it('keeps nothing for workflow actions or scheduled publishing', async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(undefined, prefix);
    await s.articles.create(article('a1'), T0);
    expect((await s.articles.act('a1', 1, { type: 'schedule', at: T1 }, author, T0)).ok).toBe(true);
    expect(await s.articles.publishDue(T2)).toEqual({ published: ['a1'], failed: [] });
    expect((await s.articles.act('a1', 3, { type: 'unpublish' }, author, T3)).ok).toBe(true);
    expect(await kept(prefix, 'a1')).toEqual([]);
    expect(await s.articles.history('a1')).toEqual({ items: [] });
  });

  it.each([
    [1, [5]],
    [3, [3, 4, 5]],
    [0, []],
  ])('keeps exactly the last %i versions', async (keep, revs) => {
    const prefix = `history${String(++n)}`;
    const s = await store(keep, prefix);
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 5);
    expect(await kept(prefix, 'a1')).toEqual(revs);
    expect((await s.articles.history('a1')).items.map((e) => e.rev)).toEqual([...revs].reverse());
  });

  it('keeps the last versions when workflow actions move the rev between edits', async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(2, prefix);
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 2);
    expect((await s.articles.act('a1', 3, { type: 'publish' }, author, T3)).ok).toBe(true);
    for (let rev = 4; rev <= 6; rev += 1) {
      expect((await s.articles.update('a1', rev, { title: `Edit ${String(rev)}` }, T4)).ok).toBe(
        true
      );
    }
    expect(await kept(prefix, 'a1')).toEqual([5, 6]);
    expect((await s.articles.history('a1')).items.map((e) => e.rev)).toEqual([6, 5]);
  });

  it('catches up two versions a change when keep is lowered', async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(4, prefix);
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 4);
    expect(await kept(prefix, 'a1')).toEqual([1, 2, 3, 4]);

    const smaller = await store(1, prefix);
    const after: number[][] = [];
    for (let rev = 5; rev <= 7; rev += 1) {
      expect(
        (await smaller.articles.update('a1', rev, { title: `Edit ${String(rev)}` }, T4)).ok
      ).toBe(true);
      after.push(await kept(prefix, 'a1'));
    }
    expect(after).toEqual([[3, 4, 5], [5, 6], [7]]);
  });

  it('pages the list with a cursor and refuses a cursor from another list', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    await s.articles.create(article('a2'), T0);
    await retitle(s, 'a1', 3);
    await retitle(s, 'a2', 1);

    const first = await s.articles.history('a1', { limit: 2 });
    expect(first.items.map((e) => e.rev)).toEqual([3, 2]);
    expect(first.cursor).toBeDefined();
    const second = await s.articles.history('a1', { limit: 2, cursor: first.cursor });
    expect(second.items.map((e) => e.rev)).toEqual([1]);

    await expect(s.articles.history('a2', { cursor: first.cursor })).rejects.toThrow(RangeError);
    expect(await s.articles.history('missing')).toEqual({ items: [] });
  });

  it('keeps page versions too', async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(undefined, prefix);
    await s.pages.create(page('p1', 'about'), T0);
    expect((await s.pages.update('p1', 1, { title: 'About us' }, T1)).ok).toBe(true);
    expect(await kept(prefix, 'p1', 'page')).toEqual([1]);
    expect((await s.pages.historyAt('p1', 1))?.item).toMatchObject({ title: 'Page p1' });
  });

  describe('restore', () => {
    it('writes a kept version back as a new revision and keeps the one it replaces', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'], excerpt: 'First' }), T0);
      await s.articles.update(
        'a1',
        1,
        { title: 'Second', slug: 'second', tagIds: ['t2'], excerpt: undefined },
        T1
      );
      expect((await s.articles.act('a1', 2, { type: 'publish' }, author, T2)).ok).toBe(true);

      const restored = await s.articles.restore('a1', 3, 1, T3);
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.rev).toBe(4);
      expect(restored.value.item).toMatchObject({
        title: 'Title a1',
        slug: 'a1',
        tagIds: ['t1'],
        excerpt: 'First',
        status: 'published',
        publishedAt: T2,
        createdAt: T0,
        updatedAt: T3,
        ownerId: 'au-1',
      });
      expect((await s.articles.getBySlug('a1'))?.item.id).toBe('a1');
      expect((await s.articles.listByTerm('tag', 't1')).items.map((a) => a.item.id)).toEqual([
        'a1',
      ]);
      expect((await s.articles.listByTerm('tag', 't2')).items).toEqual([]);
      // The version restore replaced (rev 3, published as "Second") is kept.
      expect((await s.articles.history('a1')).items.map((e) => [e.rev, e.title])).toEqual([
        [3, 'Second'],
        [1, 'Title a1'],
      ]);
    });

    it('refuses a stale rev, a version not kept and an item not there', async () => {
      const s = await store(2);
      await s.articles.create(article('a1'), T0);
      await retitle(s, 'a1', 3);
      expect(await s.articles.restore('a1', 3, 2, T4)).toEqual({ ok: false, error: 'conflict' });
      expect(await s.articles.restore('a1', 4, 1, T4)).toEqual({ ok: false, error: 'not_found' });
      expect(await s.articles.restore('a1', 4, 4, T4)).toEqual({ ok: false, error: 'not_found' });
      expect(await s.articles.restore('gone', 1, 1, T4)).toEqual({
        ok: false,
        error: 'not_found',
      });
      expect((await s.articles.get('a1'))?.rev).toBe(4);
    });

    it('refuses a version whose slug another article took since', async () => {
      const s = await store();
      await s.articles.create(article('a1'), T0);
      await s.articles.update('a1', 1, { slug: 'moved' }, T1);
      // a1's old slug is retired, so another article may claim it.
      expect((await s.articles.create(article('a2', { slug: 'a1' }), T2)).ok).toBe(true);
      expect(await s.articles.restore('a1', 2, 1, T3)).toEqual({ ok: false, error: 'slug_taken' });
    });

    it('refuses a version whose terms are gone', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t2'] }), T0);
      await s.articles.update('a1', 1, { tagIds: ['t1'] }, T1);
      const tag = await s.tags.get('t2');
      expect((await s.tags.remove('t2', tag?.rev ?? 0)).ok).toBe(true);
      expect(await s.articles.restore('a1', 2, 1, T2)).toEqual({
        ok: false,
        error: 'term_missing',
        missing: [{ kind: 'tag', id: 't2' }],
      });
    });

    it('checks a version against the fields schema the store has now', async () => {
      const prefix = `history${String(++n)}`;
      const open = z.record(z.string(), z.unknown()) as z.ZodType<Fields>;
      const before = await store(undefined, prefix, { fields: { article: open } });
      await before.articles.create(article('a1', { fields: { serves: 'four' } }), T0);
      await before.articles.update('a1', 1, { fields: { serves: 4 } }, T1);

      const strict = z.object({ serves: z.number() }) as unknown as z.ZodType<Fields>;
      const after = await store(undefined, prefix, { fields: { article: strict } });
      const result = await after.articles.restore('a1', 2, 1, T2);
      expect(result).toMatchObject({ ok: false, error: 'invalid' });
    });
  });

  it('deletes the kept versions when the item is removed, after actions too', async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(3, prefix);
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 5);
    expect(await kept(prefix, 'a1')).toEqual([3, 4, 5]);
    expect((await s.articles.act('a1', 6, { type: 'publish' }, author, T4)).ok).toBe(true);
    expect((await s.articles.act('a1', 7, { type: 'unpublish' }, author, T4)).ok).toBe(true);
    // A store keeping fewer still deletes every version the item lists.
    const smaller = await store(1, prefix);
    expect((await smaller.articles.remove('a1', 8)).ok).toBe(true);
    expect(await kept(prefix, 'a1')).toEqual([]);
  });

  it('never lists kept revs as part of the item', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 1);
    expect((await s.articles.get('a1'))?.item).not.toHaveProperty('keptRevs');
    expect((await s.articles.list('draft')).items[0]?.item).not.toHaveProperty('keptRevs');
  });

  it("shows a reused id none of the removed item's versions", async () => {
    const prefix = `history${String(++n)}`;
    const s = await store(3, prefix);
    await s.articles.create(article('a1'), T0);
    await retitle(s, 'a1', 2);
    expect((await s.articles.remove('a1', 3)).ok).toBe(true);
    // A version left behind, as a failed cleanup or an older library could leave one.
    await documentClient().send(
      new PutCommand({
        TableName: tableName,
        Item: {
          [DEFAULT_KEY_NAMES.pk]: historyPartition(prefix, 'article', 'a1'),
          [DEFAULT_KEY_NAMES.sk]: '1'.padStart(16, '0'),
          ...article('a1'),
          kind: 'history',
          rev: 1,
          incarnation: 'earlier',
        },
      })
    );

    const created = await s.articles.create(article('a1', { title: 'Again' }), T3);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(await s.articles.history('a1')).toEqual({ items: [] });
    expect(await s.articles.historyAt('a1', 1)).toBeUndefined();
    expect(await s.articles.restore('a1', created.value.rev, 1, T4)).toEqual({
      ok: false,
      error: 'not_found',
    });
  });
});
