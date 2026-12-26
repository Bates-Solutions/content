import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Actor } from '@bates-solutions/content-core';
import type { ArticleChanges, ContentStore, NewArticle, NewPage } from '../index.js';
import { createContentStore } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-09T12:00:00.000Z';
const T1 = '2026-12-09T13:00:00.000Z';
const T2 = '2026-12-09T14:00:00.000Z';
const T3 = '2026-12-09T15:00:00.000Z';
const T4 = '2026-12-09T16:00:00.000Z';

const author: Actor = { authorId: 'au-1', role: 'author' };
const contributor: Actor = { authorId: 'au-2', role: 'contributor' };
const editor: Actor = { authorId: 'au-9', role: 'editor' };

const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

function article(id: string, slug: string = id): NewArticle {
  return {
    id,
    slug,
    title: `Title ${id}`,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
  };
}

function page(id: string, slug: string, parentId?: string): NewPage {
  return {
    id,
    slug,
    title: `Page ${id}`,
    body,
    ownerId: 'au-1',
    ...(parentId === undefined ? {} : { parentId }),
  };
}

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

/** The author the article fixtures credit: articles may only reference terms that exist. */
const AUTHOR = { id: 'au-1', slug: 'au-1', name: 'Author' };

/**
 * A store on a fresh prefix, so tests share the table without seeing each
 * other, holding the fixtures' author.
 */
async function store(prefix = `site${String(++n)}`): Promise<ContentStore> {
  const s = createContentStore({ client: documentClient(), tableName, prefix });
  await s.authors.create(AUTHOR);
  return s;
}

/**
 * A store whose client runs `between` once, just before its first command of
 * the given type: another writer landing between the store's read and write. History is
 * off, so a page update is a lone Put.
 */
function racing(
  prefix: string,
  type: typeof PutCommand | typeof TransactWriteCommand,
  between: () => Promise<unknown>
): ContentStore {
  const real = documentClient();
  let pending: (() => Promise<unknown>) | undefined = between;
  const client = {
    send: async (command: unknown) => {
      if (pending !== undefined && command instanceof type) {
        const run = pending;
        pending = undefined;
        await run();
      }
      return real.send(command as PutCommand);
    },
  } as unknown as DynamoDBDocumentClient;
  return createContentStore({ client, tableName, prefix, history: { keep: 0 } });
}

describe.skipIf(endpoint === undefined)('content store (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  describe('create and read', () => {
    it('writes a draft at rev 1, readable by id and slug', async () => {
      const { articles } = await store();
      const created = await articles.create(article('a1', 'hello-world'), T0);
      expect(created).toEqual({
        ok: true,
        value: {
          rev: 1,
          item: {
            ...article('a1', 'hello-world'),
            status: 'draft',
            createdAt: T0,
            updatedAt: T0,
          },
        },
      });
      expect(await articles.get('a1')).toEqual(created.ok && created.value);
      expect(await articles.getBySlug('hello-world')).toEqual(created.ok && created.value);
      expect(await articles.get('missing')).toBeUndefined();
      expect(await articles.getBySlug('missing')).toBeUndefined();
    });

    it('ignores workflow fields passed in, so a new item is always a draft', async () => {
      const { articles } = await store();
      const sneaky = {
        ...article('a1'),
        status: 'published',
        publishedAt: T0,
      } as unknown as NewArticle;
      const created = await articles.create(sneaky, T1);
      expect(created.ok && created.value.item).toMatchObject({ status: 'draft', createdAt: T1 });
      expect(created.ok && 'publishedAt' in created.value.item).toBe(false);
    });

    it('refuses a duplicate id or slug, and writes nothing', async () => {
      const { articles } = await store();
      await articles.create(article('a1', 'one'), T0);
      expect(await articles.create(article('a1', 'other'), T0)).toEqual({
        ok: false,
        error: 'exists',
      });
      expect(await articles.getBySlug('other')).toBeUndefined();
      expect(await articles.create(article('a2', 'one'), T0)).toEqual({
        ok: false,
        error: 'slug_taken',
      });
      expect(await articles.get('a2')).toBeUndefined();
    });

    it('reports schema issues instead of writing', async () => {
      const { articles } = await store();
      const result = await articles.create({ ...article('a1'), slug: 'Not A Slug' }, T0);
      expect(result).toMatchObject({ ok: false, error: 'invalid' });
      expect(!result.ok && 'issues' in result && result.issues[0]?.path).toEqual(['slug']);
      expect(await articles.get('a1')).toBeUndefined();
    });

    it('throws on a clock value without an offset', async () => {
      const { articles } = await store();
      await expect(articles.create(article('a1'), '2026-12-09 12:00')).rejects.toThrow(RangeError);
    });
  });

  describe('update', () => {
    it('changes content, bumps rev, and refuses a stale rev', async () => {
      const { articles } = await store();
      await articles.create({ ...article('a1'), excerpt: 'old' }, T0);
      const updated = await articles.update('a1', 1, { title: 'New', excerpt: undefined }, T1);
      expect(updated.ok && updated.value.rev).toBe(2);
      expect(updated.ok && updated.value.item).toMatchObject({
        title: 'New',
        createdAt: T0,
        updatedAt: T1,
      });
      expect(updated.ok && 'excerpt' in updated.value.item).toBe(false);
      expect(await articles.update('a1', 1, { title: 'Late' }, T2)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect(await articles.update('nope', 1, { title: 'x' }, T2)).toEqual({
        ok: false,
        error: 'not_found',
      });
    });

    it('refuses a write when another lands between its read and write', async () => {
      // A page edit is a lone Put; an article's carries its author memberships.
      const prefix = 'race-put';
      const other = (await store(prefix)).pages;
      await other.create(page('p1', 'about'), T0);
      const { pages } = racing(prefix, PutCommand, () =>
        other.update('p1', 1, { title: 'Theirs' }, T1)
      );
      expect(await pages.update('p1', 1, { title: 'Mine' }, T2)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await other.get('p1'))?.item.title).toBe('Theirs');
    });

    it('refuses an article edit when another lands between its read and write', async () => {
      const prefix = 'race-article';
      const other = (await store(prefix)).articles;
      await other.create(article('a1'), T0);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.update('a1', 1, { title: 'Theirs' }, T1)
      );
      expect(await articles.update('a1', 1, { title: 'Mine' }, T2)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await other.get('a1'))?.item.title).toBe('Theirs');
    });

    it('refuses a slug move when an edit lands between its read and write', async () => {
      const prefix = 'race-move';
      const other = (await store(prefix)).articles;
      await other.create(article('a1', 'start'), T0);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.update('a1', 1, { title: 'Theirs' }, T1)
      );
      expect(await articles.update('a1', 1, { slug: 'moved' }, T2)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await other.getBySlug('start'))?.item.title).toBe('Theirs');
      expect(await other.getBySlug('moved')).toBeUndefined();
    });

    it('never changes workflow or audit fields', async () => {
      const { articles } = await store();
      await articles.create(article('a1'), T0);
      const sneaky = {
        status: 'published',
        ownerId: 'someone-else',
        createdAt: T3,
        publishedAt: T3,
      } as unknown as ArticleChanges;
      const updated = await articles.update('a1', 1, sneaky, T1);
      expect(updated.ok && updated.value.item).toMatchObject({
        status: 'draft',
        ownerId: 'au-1',
        createdAt: T0,
      });
      expect(updated.ok && 'publishedAt' in updated.value.item).toBe(false);
    });

    it('moves the slug claim with the slug', async () => {
      const { articles } = await store();
      await articles.create(article('a1', 'first'), T0);
      const moved = await articles.update('a1', 1, { slug: 'second' }, T1);
      expect(moved.ok).toBe(true);
      expect(await articles.getBySlug('first')).toBeUndefined();
      expect((await articles.getBySlug('second'))?.item.id).toBe('a1');
      // The old slug is free again.
      expect((await articles.create(article('a2', 'first'), T1)).ok).toBe(true);
    });

    it('refuses a taken slug and leaves both items as they were', async () => {
      const { articles } = await store();
      await articles.create(article('a1', 'one'), T0);
      await articles.create(article('a2', 'two'), T0);
      expect(await articles.update('a2', 1, { slug: 'one' }, T1)).toEqual({
        ok: false,
        error: 'slug_taken',
      });
      expect((await articles.getBySlug('one'))?.item.id).toBe('a1');
      expect((await articles.getBySlug('two'))?.item.id).toBe('a2');
      expect((await articles.get('a2'))?.rev).toBe(1);
    });
  });

  describe('workflow', () => {
    it('applies actions with role rules and lists by status', async () => {
      const { articles } = await store();
      await articles.create(article('a1'), T0);
      await articles.create(article('a2'), T1);

      expect(await articles.act('a1', 1, { type: 'publish' }, contributor, T1)).toEqual({
        ok: false,
        error: 'forbidden',
      });
      expect(await articles.act('a1', 1, { type: 'unpublish' }, author, T1)).toEqual({
        ok: false,
        error: 'invalid_transition',
      });
      const published = await articles.act('a1', 1, { type: 'publish' }, author, T2);
      expect(published.ok && published.value).toMatchObject({
        rev: 2,
        item: { status: 'published', publishedAt: T2, updatedAt: T2 },
      });
      expect(await articles.act('a1', 1, { type: 'archive' }, author, T3)).toEqual({
        ok: false,
        error: 'conflict',
      });

      const live = await articles.list('published');
      expect(live.items.map((s) => s.item.id)).toEqual(['a1']);
      const drafts = await articles.list('draft');
      expect(drafts.items.map((s) => s.item.id)).toEqual(['a2']);
    });

    it('refuses an action when an edit lands between its read and write', async () => {
      const prefix = 'race-act';
      const other = (await store(prefix)).articles;
      await other.create(article('a1'), T0);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.update('a1', 1, { title: 'Theirs' }, T1)
      );
      expect(await articles.act('a1', 1, { type: 'publish' }, author, T2)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await other.get('a1'))?.item).toMatchObject({ status: 'draft', title: 'Theirs' });
    });

    it('skips a due item unscheduled after the index read', async () => {
      const prefix = 'race-due';
      const other = (await store(prefix)).articles;
      await other.create(article('a1'), T0);
      await other.act('a1', 1, { type: 'schedule', at: T1 }, author, T0);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.act('a1', 2, { type: 'unschedule' }, author, T1)
      );
      expect(await articles.publishDue(T2)).toEqual({ published: [], failed: [] });
      expect((await other.get('a1'))?.item.status).toBe('draft');
    });

    it('keeps publishing past a write that throws, and reports both', async () => {
      const prefix = 'due-throws';
      const other = (await store(prefix)).articles;
      for (const id of ['a1', 'a2', 'a3']) {
        await other.create(article(id), T0);
        await other.act(id, 1, { type: 'schedule', at: T1 }, author, T0);
      }
      const throttled = new Error('Rate exceeded');
      const { articles } = racing(prefix, TransactWriteCommand, () => Promise.reject(throttled));
      const result = await articles.publishDue(T2);
      expect(result.failed).toEqual([{ id: 'a1', error: throttled }]);
      expect(result.published).toEqual(['a2', 'a3']);
      // The failed item is still due, so the next run picks it up.
      expect(await other.publishDue(T2)).toEqual({ published: ['a1'], failed: [] });
    });

    it('removes workflow fields the new state leaves out', async () => {
      const { articles } = await store();
      await articles.create(article('a1'), T0);
      await articles.act('a1', 1, { type: 'schedule', at: T3 }, author, T1);
      const back = await articles.act('a1', 2, { type: 'unschedule' }, author, T2);
      expect(back.ok && back.value.item.status).toBe('draft');
      expect(back.ok && 'scheduledFor' in back.value.item).toBe(false);
      expect((await articles.list('scheduled')).items).toEqual([]);
    });

    it('publishes scheduled items once they are due, dated at their schedule', async () => {
      const { articles } = await store();
      await articles.create(article('a1'), T0);
      await articles.create(article('a2'), T0);
      await articles.act('a1', 1, { type: 'schedule', at: T2 }, author, T0);
      await articles.act('a2', 1, { type: 'schedule', at: T4 }, editor, T0);

      expect(await articles.publishDue(T1)).toEqual({ published: [], failed: [] });
      // A late run (T3) still dates the post at its schedule (T2).
      expect(await articles.publishDue(T3)).toEqual({ published: ['a1'], failed: [] });
      expect((await articles.get('a1'))?.item).toMatchObject({
        status: 'published',
        publishedAt: T2,
        updatedAt: T3,
      });
      expect((await articles.get('a1'))?.item.scheduledFor).toBeUndefined();
      expect((await articles.list('scheduled')).items.map((s) => s.item.id)).toEqual(['a2']);
    });
  });

  describe('list', () => {
    it('pages newest first with a cursor, and refuses a cursor from another list', async () => {
      const { articles } = await store();
      for (const [i, at] of [T0, T1, T2].entries()) {
        await articles.create(article(`a${String(i)}`), at);
      }
      const first = await articles.list('draft', { limit: 2 });
      expect(first.items.map((s) => s.item.id)).toEqual(['a2', 'a1']);
      expect(first.cursor).toBeDefined();
      const second = await articles.list('draft', { limit: 2, cursor: first.cursor });
      expect(second.items.map((s) => s.item.id)).toEqual(['a0']);

      await expect(articles.list('published', { cursor: first.cursor ?? '' })).rejects.toThrow(
        RangeError
      );
      await expect(articles.list('draft', { limit: 0 })).rejects.toThrow(RangeError);
    });
  });

  describe('sites', () => {
    it('keeps prefixes apart: same slugs, separate lists', async () => {
      const one = await store('alpha');
      const two = await store('beta');
      expect((await one.articles.create(article('a1', 'shared'), T0)).ok).toBe(true);
      expect((await two.articles.create(article('a1', 'shared'), T0)).ok).toBe(true);
      await one.articles.act('a1', 1, { type: 'publish' }, author, T1);
      expect((await one.articles.list('published')).items).toHaveLength(1);
      expect((await two.articles.list('published')).items).toHaveLength(0);
      expect((await two.articles.getBySlug('shared'))?.item.status).toBe('draft');
    });

    it('refuses a prefix that could reach into another', () => {
      expect(() =>
        createContentStore({ client: documentClient(), tableName, prefix: 'a#b' })
      ).toThrow(RangeError);
    });

    it.each([
      ['an item field', { pk: 'id' }],
      ['a store attribute', { gsi1sk: 'rev' }],
      ['a repeated name', { sk: 'pk' }],
      ['an empty name', { gsi1: '' }],
    ])('refuses key names that collide: %s', (_label, keyNames) => {
      expect(() =>
        createContentStore({ client: documentClient(), tableName, prefix: 's', keyNames })
      ).toThrow(RangeError);
    });

    it('ignores undefined key names, keeping the defaults', async () => {
      const { articles, authors } = createContentStore({
        client: documentClient(),
        tableName,
        prefix: 'undefined-names',
        keyNames: { pk: undefined } as unknown as { pk: string },
      });
      await authors.create(AUTHOR);
      expect((await articles.create(article('a1'), T0)).ok).toBe(true);
    });

    it('refuses a client that wraps numbers', () => {
      const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
        unmarshallOptions: { wrapNumbers: true },
      });
      expect(() => createContentStore({ client, tableName, prefix: 's' })).toThrow(RangeError);
    });
  });

  describe('pages', () => {
    it('makes slugs unique among siblings only', async () => {
      const { pages } = await store();
      await pages.create(page('about', 'about'), T0);
      await pages.create(page('contact', 'contact'), T0);
      expect((await pages.create(page('p1', 'team', 'about'), T0)).ok).toBe(true);
      expect((await pages.create(page('p2', 'team', 'contact'), T0)).ok).toBe(true);
      expect(await pages.create(page('p3', 'team', 'about'), T0)).toEqual({
        ok: false,
        error: 'slug_taken',
      });
      expect((await pages.getBySlug('team', 'contact'))?.item.id).toBe('p2');
      expect(await pages.getBySlug('team')).toBeUndefined();
    });

    it('moves the claim when a page changes parent', async () => {
      const { pages } = await store();
      await pages.create(page('p1', 'team', 'about'), T0);
      expect((await pages.update('p1', 1, { parentId: 'company' }, T1)).ok).toBe(true);
      expect(await pages.getBySlug('team', 'about')).toBeUndefined();
      expect((await pages.getBySlug('team', 'company'))?.item.id).toBe('p1');
    });
  });

  describe('remove', () => {
    it('deletes the item and frees its slug, on the current rev only', async () => {
      const { articles } = await store();
      await articles.create(article('a1', 'gone'), T0);
      expect(await articles.remove('a1', 2)).toEqual({ ok: false, error: 'conflict' });
      expect(await articles.remove('a1', 1)).toEqual({ ok: true, value: null });
      expect(await articles.get('a1')).toBeUndefined();
      expect(await articles.getBySlug('gone')).toBeUndefined();
      expect(await articles.remove('a1', 1)).toEqual({ ok: false, error: 'not_found' });
    });

    describe.each(['articles', 'pages'] as const)('%s at a removed id', (repo) => {
      const input = (slug: string) =>
        repo === 'articles' ? article('x1', slug) : page('x1', slug);

      it('reads as missing everywhere, and refuses writes as not_found', async () => {
        const s = (await store())[repo] as unknown as ContentStore['articles'];
        await s.create(input('gone') as NewArticle, T0);
        await s.update('x1', 1, { slug: 'gone-2' }, T1);
        expect((await s.remove('x1', 2)).ok).toBe(true);
        expect(await s.get('x1')).toBeUndefined();
        expect(await s.getBySlug('gone-2')).toBeUndefined();
        expect(await s.resolveSlug('gone')).toBeUndefined();
        expect((await s.list('draft')).items).toEqual([]);
        expect(await s.update('x1', 3, { title: 'Late' }, T2)).toEqual({
          ok: false,
          error: 'not_found',
        });
        expect(await s.act('x1', 3, { type: 'publish' }, author, T2)).toEqual({
          ok: false,
          error: 'not_found',
        });
        expect(await s.remove('x1', 3)).toEqual({ ok: false, error: 'not_found' });
      });

      it('carries revisions on, so a rev read before the remove never reaches the new item', async () => {
        const s = (await store())[repo] as unknown as ContentStore['articles'];
        await s.create(input('first') as NewArticle, T0);
        expect((await s.remove('x1', 1)).ok).toBe(true);
        const again = await s.create(input('second') as NewArticle, T1);
        expect(again.ok && again.value.rev).toBe(3);
        expect(await s.update('x1', 1, { title: 'Stale' }, T2)).toEqual({
          ok: false,
          error: 'conflict',
        });
        expect(await s.act('x1', 1, { type: 'publish' }, author, T2)).toEqual({
          ok: false,
          error: 'conflict',
        });
        expect(await s.remove('x1', 1)).toEqual({ ok: false, error: 'conflict' });
        expect((await s.get('x1'))?.rev).toBe(3);
        expect((await s.list('draft')).items.map((x) => x.item.id)).toEqual(['x1']);
        // Removed again, it carries on once more.
        expect((await s.remove('x1', 3)).ok).toBe(true);
        const third = await s.create(input('third') as NewArticle, T3);
        expect(third.ok && third.value.rev).toBe(5);
      });
    });

    it('refuses a create over a tombstone when another create lands first', async () => {
      const prefix = 'race-recreate';
      const other = (await store(prefix)).articles;
      await other.create(article('a1', 'first'), T0);
      expect((await other.remove('a1', 1)).ok).toBe(true);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.create(article('a1', 'theirs'), T1)
      );
      expect(await articles.create(article('a1', 'mine'), T1)).toEqual({
        ok: false,
        error: 'exists',
      });
      expect((await other.get('a1'))?.item.slug).toBe('theirs');
      expect(await other.getBySlug('mine')).toBeUndefined();
    });

    it('refuses a create over a tombstone that moved on since it was read', async () => {
      const prefix = 'race-recreate-removed';
      const other = (await store(prefix)).articles;
      await other.create(article('a1', 'first'), T0);
      expect((await other.remove('a1', 1)).ok).toBe(true);
      // Between the read (tombstone at 2) and the write, an item comes and goes:
      // it had rev 3 and leaves a tombstone at 4. Writing at 3 would reuse its rev.
      const { articles } = racing(prefix, TransactWriteCommand, async () => {
        const between = await other.create(article('a1', 'between'), T1);
        expect(between.ok && between.value.rev).toBe(3);
        expect((await other.remove('a1', 3)).ok).toBe(true);
      });
      expect(await articles.create(article('a1', 'mine'), T1)).toEqual({
        ok: false,
        error: 'exists',
      });
      expect(await other.get('a1')).toBeUndefined();
      const again = await other.create(article('a1', 'later'), T2);
      expect(again.ok && again.value.rev).toBe(5);
    });

    it('refuses a delete when an edit lands between its read and write', async () => {
      const prefix = 'race-remove';
      const other = (await store(prefix)).articles;
      await other.create(article('a1', 'kept'), T0);
      const { articles } = racing(prefix, TransactWriteCommand, () =>
        other.update('a1', 1, { title: 'Theirs' }, T1)
      );
      expect(await articles.remove('a1', 1)).toEqual({ ok: false, error: 'conflict' });
      expect((await other.getBySlug('kept'))?.item.title).toBe('Theirs');
    });
  });
});

describe.skipIf(endpoint === undefined)('custom key names', () => {
  const names = { pk: 'PK', sk: 'SK', gsi1pk: 'GSI1PK', gsi1sk: 'GSI1SK', gsi1: 'GSI1' };
  let custom = '';
  let dropCustom: () => Promise<void> = () => Promise.resolve();

  beforeAll(async () => {
    ({ tableName: custom, drop: dropCustom } = await createTable(names));
  });
  afterAll(async () => {
    await dropCustom();
  });

  it('works on a table with other attribute and index names', async () => {
    const { articles, authors } = createContentStore({
      client: documentClient(),
      tableName: custom,
      prefix: 'site',
      keyNames: names,
    });
    await authors.create(AUTHOR);
    await articles.create(article('a1', 'hi'), T0);
    expect((await articles.getBySlug('hi'))?.item.id).toBe('a1');
    expect((await articles.list('draft')).items).toHaveLength(1);
    expect(await articles.get('a1')).not.toHaveProperty('item.PK');
  });
});
