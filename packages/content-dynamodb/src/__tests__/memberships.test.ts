import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BatchGetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  MAX_ARTICLE_AUTHORS,
  MAX_ARTICLE_CATEGORIES,
  MAX_ARTICLE_TAGS,
} from '@bates-solutions/content-core';
import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore, NewArticle, TermKind } from '../index.js';
import { createContentStore } from '../index.js';
import { DEFAULT_KEY_NAMES, archivePartition, membershipKey, statusSortKey } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-09T12:00:00.000Z';
const T1 = '2026-12-09T13:00:00.000Z';
const T2 = '2026-12-09T14:00:00.000Z';
const T3 = '2026-12-09T15:00:00.000Z';
const T4 = '2026-12-09T16:00:00.000Z';

const author: Actor = { authorId: 'au-1', role: 'author' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

function article(id: string, terms: Partial<NewArticle> = {}): NewArticle {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
    ...terms,
  };
}

/** A store on a fresh prefix holding author au-1 and tags t1 and t2. */
async function store(prefix = `members${String(++n)}`): Promise<ContentStore> {
  const s = createContentStore({ client: documentClient(), tableName, prefix });
  await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  await s.tags.create({ id: 't1', slug: 't1', name: 'One' });
  await s.tags.create({ id: 't2', slug: 't2', name: 'Two' });
  return s;
}

/**
 * A store on `prefix` whose client records every command it sends. History is
 * off unless `keep` says otherwise, so its writes are the memberships alone.
 */
function recording(prefix: string, keep = 0): { store: ContentStore; sent: unknown[] } {
  const real = documentClient();
  const sent: unknown[] = [];
  const client = {
    send: (command: unknown) => {
      sent.push(command);
      return real.send(command as PutCommand);
    },
  } as unknown as DynamoDBDocumentClient;
  return { store: createContentStore({ client, tableName, prefix, history: { keep } }), sent };
}

/**
 * A store on `prefix` whose batch reads process at most two keys each, and
 * none when `progress` says no, returning the rest as unprocessed, the way
 * DynamoDB does under load. Results come back in reverse key order.
 */
function batching(
  prefix: string,
  progress: () => boolean
): { store: ContentStore; reads: () => number } {
  const real = documentClient();
  let count = 0;
  const client = {
    send: async (command: unknown) => {
      if (!(command instanceof BatchGetCommand)) return real.send(command as PutCommand);
      count += 1;
      const [table, request] = Object.entries(command.input.RequestItems ?? {})[0] ?? [];
      const keys = request?.Keys ?? [];
      const done = progress() ? keys.slice(0, 2) : [];
      const got =
        done.length === 0
          ? { Responses: { [table ?? '']: [] } }
          : await real.send(
              new BatchGetCommand({ RequestItems: { [table ?? '']: { ...request, Keys: done } } })
            );
      const rest = keys.slice(done.length);
      return {
        Responses: { [table ?? '']: [...(got.Responses?.[table ?? ''] ?? [])].reverse() },
        UnprocessedKeys: rest.length === 0 ? {} : { [table ?? '']: { ...request, Keys: rest } },
      };
    },
  } as unknown as DynamoDBDocumentClient;
  return { store: createContentStore({ client, tableName, prefix }), reads: () => count };
}

/**
 * A store whose client runs `between` once, just before its first transaction:
 * another writer landing between the store's reads and write.
 */
function racing(prefix: string, between: () => Promise<unknown>): ContentStore {
  const real = documentClient();
  let pending: (() => Promise<unknown>) | undefined = between;
  const client = {
    send: async (command: unknown) => {
      if (pending !== undefined && command instanceof TransactWriteCommand) {
        const run = pending;
        pending = undefined;
        await run();
      }
      return real.send(command as PutCommand);
    },
  } as unknown as DynamoDBDocumentClient;
  return createContentStore({ client, tableName, prefix });
}

async function archive(s: ContentStore, kind: TermKind, id: string): Promise<string[]> {
  return (await s.articles.listByTerm(kind, id, { limit: 100 })).items.map((a) => a.item.id);
}

/** How many archive index entries a term has, read straight from the index. */
async function indexed(prefix: string, kind: TermKind, id: string): Promise<number> {
  const names = DEFAULT_KEY_NAMES;
  const out = await documentClient().send(
    new QueryCommand({
      TableName: tableName,
      IndexName: names.gsi1,
      KeyConditionExpression: '#gpk = :gpk',
      ExpressionAttributeNames: { '#gpk': names.gsi1pk },
      ExpressionAttributeValues: { ':gpk': archivePartition(prefix, kind, id) },
    })
  );
  return out.Count ?? 0;
}

async function removeTag(s: ContentStore, id: string) {
  const tag = await s.tags.get(id);
  return s.tags.remove(id, tag?.rev ?? 0);
}

async function publish(s: ContentStore, id: string, now: string): Promise<void> {
  const current = await s.articles.get(id);
  const result = await s.articles.act(id, current?.rev ?? 0, { type: 'publish' }, author, now);
  expect(result.ok).toBe(true);
}

describe.skipIf(endpoint === undefined)('article term memberships (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  describe('archives', () => {
    it('lists only published articles, and keeps the date through unpublish and republish', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      expect(await archive(s, 'tag', 't1')).toEqual([]);

      await publish(s, 'a1', T1);
      expect(await archive(s, 'tag', 't1')).toEqual(['a1']);
      expect(await archive(s, 'author', 'au-1')).toEqual(['a1']);

      const published = await s.articles.get('a1');
      await s.articles.act('a1', published?.rev ?? 0, { type: 'unpublish' }, author, T2);
      expect(await archive(s, 'tag', 't1')).toEqual([]);

      await publish(s, 'a1', T3);
      const listed = (await s.articles.listByTerm('tag', 't1')).items;
      expect(listed.map((a) => a.item.publishedAt)).toEqual([T1]);

      const republished = await s.articles.get('a1');
      await s.articles.act('a1', republished?.rev ?? 0, { type: 'archive' }, author, T4);
      expect(await archive(s, 'tag', 't1')).toEqual([]);
    });

    it('keeps only published articles in the archive index', async () => {
      const prefix = `members${String(++n)}`;
      const s = await store(prefix);
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      expect(await indexed(prefix, 'tag', 't1')).toBe(0);
      await publish(s, 'a1', T1);
      expect(await indexed(prefix, 'tag', 't1')).toBe(1);
      await s.articles.act('a1', 2, { type: 'archive' }, author, T2);
      expect(await indexed(prefix, 'tag', 't1')).toBe(0);
    });

    it.each([
      ['no longer published', { tagIds: ['t1'] }, false],
      ['taken off the term', { tagIds: ['t2'] }, true],
    ] as const)(
      'leaves out an article the index still lists but %s',
      async (_label, terms, live) => {
        const prefix = `members${String(++n)}`;
        const s = await store(prefix);
        await s.articles.create(article('a1', { tagIds: [...terms.tagIds] }), T0);
        if (live) await publish(s, 'a1', T0);
        // The entry a lagging index could still hold for t1.
        const names = DEFAULT_KEY_NAMES;
        const key = membershipKey(prefix, 'tag', 't1', 'a1');
        await documentClient().send(
          new PutCommand({
            TableName: tableName,
            Item: {
              [names.pk]: key.pk,
              [names.sk]: key.sk,
              [names.gsi1pk]: archivePartition(prefix, 'tag', 't1'),
              [names.gsi1sk]: statusSortKey({
                id: 'a1',
                status: 'published',
                updatedAt: T0,
                publishedAt: T0,
              }),
              kind: 'membership',
              articleId: 'a1',
            },
          })
        );
        expect(await indexed(prefix, 'tag', 't1')).toBe(1);
        expect(await archive(s, 'tag', 't1')).toEqual([]);
      }
    );

    it('adds articles published by publishDue', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      await s.articles.act('a1', 1, { type: 'schedule', at: T1 }, author, T0);
      expect(await archive(s, 'tag', 't1')).toEqual([]);
      expect(await s.articles.publishDue(T2)).toEqual({ published: ['a1'], failed: [] });
      expect(await archive(s, 'tag', 't1')).toEqual(['a1']);
    });

    it('moves an article between archives when its terms change', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      await publish(s, 'a1', T1);
      const result = await s.articles.update('a1', 2, { tagIds: ['t2'] }, T2);
      expect(result.ok).toBe(true);
      expect(await archive(s, 'tag', 't1')).toEqual([]);
      expect(await archive(s, 'tag', 't2')).toEqual(['a1']);
    });

    it('pages newest first, and refuses a cursor from another archive', async () => {
      const s = await store();
      for (const [id, at] of [
        ['a1', T1],
        ['a2', T3],
        ['a3', T2],
      ] as const) {
        await s.articles.create(article(id, { tagIds: ['t1', 't2'] }), T0);
        await publish(s, id, at);
      }
      const first = await s.articles.listByTerm('tag', 't1', { limit: 2 });
      expect(first.items.map((a) => a.item.id)).toEqual(['a2', 'a3']);
      expect(first.cursor).toBeDefined();
      const second = await s.articles.listByTerm('tag', 't1', { limit: 2, cursor: first.cursor });
      expect(second.items.map((a) => a.item.id)).toEqual(['a1']);
      expect(second.cursor).toBeUndefined();

      await expect(
        s.articles.listByTerm('tag', 't2', { cursor: first.cursor ?? '' })
      ).rejects.toThrow(RangeError);
      await expect(s.articles.list('published', { cursor: first.cursor ?? '' })).rejects.toThrow(
        RangeError
      );
    });

    it('retries keys a batch read leaves unprocessed, and keeps the index order', async () => {
      const prefix = `members${String(++n)}`;
      const s = await store(prefix);
      for (const [id, at] of [
        ['a1', T1],
        ['a2', T2],
        ['a3', T3],
      ] as const) {
        await s.articles.create(article(id, { tagIds: ['t1'] }), T0);
        await publish(s, id, at);
      }
      // Each read returns its first two keys, reversed, and leaves the rest unprocessed.
      const { store: flaky, reads } = batching(prefix, () => true);
      expect(await archive(flaky, 'tag', 't1')).toEqual(['a3', 'a2', 'a1']);
      expect(reads()).toBe(2);
    });

    it('gives up when keys stay unprocessed', async () => {
      const prefix = `members${String(++n)}`;
      const s = await store(prefix);
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      await publish(s, 'a1', T1);
      const { store: stuck, reads } = batching(prefix, () => false);
      await expect(archive(stuck, 'tag', 't1')).rejects.toThrow('unprocessed');
      expect(reads()).toBe(5);
    });

    it('drops a term from the archive when the article is removed', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      await publish(s, 'a1', T1);
      expect((await s.articles.remove('a1', 2)).ok).toBe(true);
      expect(await archive(s, 'tag', 't1')).toEqual([]);
      expect((await removeTag(s, 't1')).ok).toBe(true);
    });
  });

  describe('term references', () => {
    it('reports every missing term on create and update', async () => {
      const s = await store();
      const created = await s.articles.create(
        article('a1', { authorIds: ['au-1', 'au-x'], tagIds: ['t1', 't-x', 't-y'] }),
        T0
      );
      expect(created).toEqual({
        ok: false,
        error: 'term_missing',
        missing: [
          { kind: 'author', id: 'au-x' },
          { kind: 'tag', id: 't-x' },
          { kind: 'tag', id: 't-y' },
        ],
      });
      expect(await s.articles.get('a1')).toBeUndefined();

      await s.articles.create(article('a1'), T0);
      const updated = await s.articles.update('a1', 1, { categoryIds: ['c-x'] }, T1);
      expect(updated).toEqual({
        ok: false,
        error: 'term_missing',
        missing: [{ kind: 'category', id: 'c-x' }],
      });
      expect((await s.articles.get('a1'))?.item.categoryIds).toEqual([]);
    });

    it('reports a removed term as missing, and takes it again once re-created', async () => {
      const s = await store();
      expect((await removeTag(s, 't1')).ok).toBe(true);
      expect(await s.articles.create(article('a1', { tagIds: ['t1'] }), T0)).toEqual({
        ok: false,
        error: 'term_missing',
        missing: [{ kind: 'tag', id: 't1' }],
      });
      expect((await s.tags.create({ id: 't1', slug: 't1', name: 'Again' })).ok).toBe(true);
      expect((await s.articles.create(article('a1', { tagIds: ['t1'] }), T0)).ok).toBe(true);
    });

    it('refuses to remove a term an article references, until it no longer does', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      expect(await removeTag(s, 't1')).toEqual({ ok: false, error: 'in_use' });
      // A draft holds the reference as much as a published article.
      expect(await s.tags.get('t1')).toBeDefined();

      await s.articles.update('a1', 1, { tagIds: [] }, T1);
      expect((await removeTag(s, 't1')).ok).toBe(true);
      expect(await s.tags.get('t1')).toBeUndefined();
    });

    it('lets a term be renamed while articles reference it, and still guards its removal', async () => {
      const s = await store();
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      const tag = await s.tags.get('t1');
      const renamed = await s.tags.update('t1', tag?.rev ?? 0, { name: 'Renamed' });
      expect(renamed.ok).toBe(true);
      expect(await removeTag(s, 't1')).toEqual({ ok: false, error: 'in_use' });
    });

    it('fails an article write when a term is removed between its read and write', async () => {
      const prefix = `members${String(++n)}`;
      const other = await store(prefix);
      await other.articles.create(article('a1'), T0);
      const s = racing(prefix, () => removeTag(other, 't1'));
      expect(await s.articles.update('a1', 1, { tagIds: ['t1'] }, T1)).toEqual({
        ok: false,
        error: 'term_missing',
        missing: [{ kind: 'tag', id: 't1' }],
      });
      expect((await other.articles.get('a1'))?.item.tagIds).toEqual([]);
    });

    it.each([
      ['never referenced before', false],
      ['referenced and dropped before', true],
    ])(
      'fails a term remove when an article references it between its read and write (%s)',
      async (_label, before) => {
        const prefix = `members${String(++n)}`;
        const other = await store(prefix);
        if (before) {
          // The tag then already has a ref version, which the racing write must move on.
          await other.articles.create(article('a2', { tagIds: ['t1'] }), T0);
          await other.articles.update('a2', 1, { tagIds: [] }, T0);
        }
        const s = racing(prefix, () =>
          other.articles.create(article('a1', { tagIds: ['t1'] }), T0)
        );
        const tag = await s.tags.get('t1');
        expect(await s.tags.remove('t1', tag?.rev ?? 0)).toEqual({ ok: false, error: 'conflict' });
        expect(await s.tags.get('t1')).toBeDefined();
        expect((await other.articles.get('a1'))?.item.tagIds).toEqual(['t1']);
      }
    );
  });

  describe('writes', () => {
    /** Two sets of terms at the caps, and article a1 published with the first. */
    async function atTheCaps(prefix: string) {
      const s = await store(prefix);
      const ids = (tag: string, count: number) =>
        Array.from({ length: count }, (_, i) => `${tag}${String(i)}`);
      const sets = ['x', 'y'].map((set) => ({
        authorIds: ids(`au-${set}`, MAX_ARTICLE_AUTHORS),
        categoryIds: ids(`c-${set}`, MAX_ARTICLE_CATEGORIES),
        tagIds: ids(`t-${set}`, MAX_ARTICLE_TAGS),
      }));
      for (const set of sets) {
        for (const id of set.authorIds) await s.authors.create({ id, slug: id, name: id });
        for (const id of set.categoryIds) await s.categories.create({ id, slug: id, name: id });
        for (const id of set.tagIds) await s.tags.create({ id, slug: id, name: id });
      }
      const [before, after] = sets as [(typeof sets)[0], (typeof sets)[0]];
      expect((await s.articles.create(article('a1', before), T0)).ok).toBe(true);
      await publish(s, 'a1', T1);
      return { s, before, after };
    }

    /** The items of the one transaction `sent` holds. */
    function transactionItems(sent: unknown[]): unknown[] {
      const transactions = sent.filter((c) => c instanceof TransactWriteCommand);
      expect(transactions).toHaveLength(1);
      return (transactions[0] as TransactWriteCommand).input.TransactItems ?? [];
    }

    it('swaps every term of an article at the cap in one transaction of at most 100 items', async () => {
      const prefix = `members${String(++n)}`;
      const { s, after } = await atTheCaps(prefix);

      // An edit keeps rev 2. Keeping one version, rev 3's write then keeps rev 3 and
      // drops rev 2: the most history adds.
      expect((await s.articles.update('a1', 2, { title: 'Edited' }, T1)).ok).toBe(true);
      const { store: watched, sent } = recording(prefix, 1);
      const result = await watched.articles.update('a1', 3, { ...after, slug: 'moved' }, T2);
      expect(result.ok).toBe(true);
      // The article, the slug claim and its release, 30 term checks, 30 new and
      // 30 dropped memberships, the kept version and the dropped one.
      expect(transactionItems(sent)).toHaveLength(95);

      expect(await archive(s, 'tag', 't-x0')).toEqual([]);
      expect(await archive(s, 'category', 'c-y9')).toEqual(['a1']);
      expect((await removeTag(s, 't-x0')).ok).toBe(true);
      expect(await removeTag(s, 't-y0')).toEqual({ ok: false, error: 'in_use' });
    });

    it('stays within 100 items while a lowered keep catches up', async () => {
      const prefix = `members${String(++n)}`;
      const { s, after } = await atTheCaps(prefix);
      // Keeping 20, two edits keep revs 2 and 3.
      expect((await s.articles.update('a1', 2, { title: 'One' }, T1)).ok).toBe(true);
      expect((await s.articles.update('a1', 3, { title: 'Two' }, T1)).ok).toBe(true);
      // Keeping one, the swap keeps rev 4 and drops two of the three older ones.
      const { store: watched, sent } = recording(prefix, 1);
      const result = await watched.articles.update('a1', 4, { ...after, slug: 'moved' }, T2);
      expect(result.ok).toBe(true);
      expect(transactionItems(sent)).toHaveLength(96);
    });

    it('applies a working copy that swaps every term within 100 items', async () => {
      const prefix = `members${String(++n)}`;
      const { s, after } = await atTheCaps(prefix);
      expect((await s.articles.update('a1', 2, { title: 'Edited' }, T1)).ok).toBe(true);
      const saved = await s.articles.saveWorking('a1', 3, { ...after, slug: 'moved' }, 'au-1', T1);
      expect(saved.ok).toBe(true);
      const { store: watched, sent } = recording(prefix, 1);
      expect((await watched.articles.applyWorking('a1', 3, T2)).ok).toBe(true);
      // The largest update, and the working copy's delete.
      expect(transactionItems(sent)).toHaveLength(96);
    });

    it('applies a working copy within 100 items while a lowered keep catches up', async () => {
      const prefix = `members${String(++n)}`;
      const { s, after } = await atTheCaps(prefix);
      expect((await s.articles.update('a1', 2, { title: 'One' }, T1)).ok).toBe(true);
      expect((await s.articles.update('a1', 3, { title: 'Two' }, T1)).ok).toBe(true);
      const saved = await s.articles.saveWorking('a1', 4, { ...after, slug: 'moved' }, 'au-1', T1);
      expect(saved.ok).toBe(true);
      const { store: watched, sent } = recording(prefix, 1);
      expect((await watched.articles.applyWorking('a1', 4, T2)).ok).toBe(true);
      expect(transactionItems(sent)).toHaveLength(97);
    });

    it('removes an article at the caps with the most history in one transaction', async () => {
      const prefix = `members${String(++n)}`;
      const { s } = await atTheCaps(prefix);
      const keeping = recording(prefix, 50).store;
      for (let rev = 2; rev < 52; rev++) {
        expect(
          (await keeping.articles.update('a1', rev, { title: `Edit ${String(rev)}` }, T1)).ok
        ).toBe(true);
      }
      expect((await s.articles.saveWorking('a1', 52, { title: 'Draft' }, 'au-1', T1)).ok).toBe(
        true
      );
      const { store: watched, sent } = recording(prefix, 50);
      expect((await watched.articles.remove('a1', 52)).ok).toBe(true);
      // The tombstone, the slug claim, 30 memberships, 50 kept versions and the working copy.
      expect(transactionItems(sent)).toHaveLength(83);
    });

    it('writes no memberships when an edit leaves them as they were', async () => {
      const prefix = `members${String(++n)}`;
      const s = await store(prefix);
      await s.articles.create(article('a1', { tagIds: ['t1', 't2'] }), T0);
      await publish(s, 'a1', T1);
      const { store: watched, sent } = recording(prefix);
      expect((await watched.articles.update('a1', 2, { title: 'New title' }, T2)).ok).toBe(true);
      expect(sent.filter((c) => c instanceof TransactWriteCommand)).toHaveLength(0);
      expect(sent.filter((c) => c instanceof PutCommand)).toHaveLength(1);
      expect(await archive(s, 'tag', 't2')).toEqual(['a1']);
    });

    it('updates only the memberships whose terms changed', async () => {
      const prefix = `members${String(++n)}`;
      const s = await store(prefix);
      await s.articles.create(article('a1', { tagIds: ['t1'] }), T0);
      const { store: watched, sent } = recording(prefix);
      expect((await watched.articles.update('a1', 1, { tagIds: ['t1', 't2'] }, T1)).ok).toBe(true);
      const [transaction] = sent.filter((c) => c instanceof TransactWriteCommand);
      // The article, t2's check, t2's membership, and the author's membership: a
      // draft's author entry sorts by updatedAt, so every save of a draft moves it.
      expect((transaction as TransactWriteCommand).input.TransactItems).toHaveLength(4);
    });
  });
});
