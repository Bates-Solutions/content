import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DynamoDBDocumentClient, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Actor, ContentStatus } from '@bates-solutions/content-core';
import type { ContentStore, ListPage, NewArticle } from '../index.js';
import { createContentStore } from '../index.js';
import { DEFAULT_KEY_NAMES, membershipKey } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-09T12:00:00.000Z';
const T1 = '2026-12-09T13:00:00.000Z';
const T2 = '2026-12-09T14:00:00.000Z';
const T3 = '2026-12-09T15:00:00.000Z';
const LATER = '2027-01-15T09:00:00.000Z';

const editor: Actor = { authorId: 'au-9', role: 'editor' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

function article(id: string, authorIds: string[] = ['au-1']): NewArticle {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body,
    authorIds,
    categoryIds: [],
    tagIds: [],
    ownerId: 'au-1',
  };
}

/** A store on a fresh prefix holding authors au-1 and au-2. */
async function store(prefix = `lists${String(++n)}`): Promise<ContentStore> {
  const s = createContentStore({ client: documentClient(), tableName, prefix });
  await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'One' });
  await s.authors.create({ id: 'au-2', slug: 'au-2', name: 'Two' });
  return s;
}

const ids = (page: ListPage<{ id: string }>) => page.items.map((s) => s.item.id);

async function act(
  s: ContentStore,
  id: string,
  action: Parameters<ContentStore['articles']['act']>[2],
  now: string
): Promise<void> {
  const current = await s.articles.get(id);
  const result = await s.articles.act(id, current?.rev ?? 0, action, editor, now);
  expect(result.ok).toBe(true);
}

/**
 * A store on `prefix` whose client runs `between` before each of its first
 * `times` transactions: another writer landing between a read and a write.
 */
function racing(prefix: string, between: () => Promise<unknown>, times = 1): ContentStore {
  const real = documentClient();
  let left = times;
  const client = {
    send: async (command: unknown) => {
      if (left > 0 && command instanceof TransactWriteCommand) {
        left -= 1;
        await between();
      }
      return real.send(command as PutCommand);
    },
  } as unknown as DynamoDBDocumentClient;
  return createContentStore({ client, tableName, prefix });
}

/** Removes the index keys from an article's author entry, as 0.6.7 and earlier wrote it. */
async function unindex(prefix: string, id: string): Promise<void> {
  const names = DEFAULT_KEY_NAMES;
  const key = membershipKey(prefix, 'author', 'au-1', id);
  await documentClient().send(
    new PutCommand({
      TableName: tableName,
      Item: { [names.pk]: key.pk, [names.sk]: key.sk, kind: 'membership', articleId: id },
    })
  );
}

/** Every id of a list, read `limit` at a time, with the pages' sizes. */
async function all(
  read: (cursor: string | undefined) => Promise<ListPage<{ id: string }>>
): Promise<{ ids: string[]; pages: number }> {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await read(cursor);
    pages += 1;
    seen.push(...ids(page));
    cursor = page.cursor;
  } while (cursor !== undefined && pages < 50);
  return { ids: seen, pages };
}

/**
 * Articles in four statuses: d0 a draft saved at T0, r1 in review since T2,
 * p2 published at T3, s3 scheduled for LATER.
 */
async function mixed(s: ContentStore): Promise<void> {
  await s.articles.create(article('d0'), T0);
  await s.articles.create(article('r1'), T1);
  await act(s, 'r1', { type: 'submit' }, T2);
  await s.articles.create(article('p2'), T1);
  await act(s, 'p2', { type: 'publish' }, T3);
  await s.articles.create(article('s3'), T1);
  await act(s, 's3', { type: 'schedule', at: LATER }, T2);
}

const FOUR: ContentStatus[] = ['draft', 'in_review', 'published', 'scheduled'];

describe.skipIf(endpoint === undefined)(
  'lists of several statuses and by author (DynamoDB Local)',
  () => {
    beforeAll(async () => {
      ({ tableName, drop } = await createTable());
    });
    afterAll(async () => {
      await drop();
    });

    describe('several statuses', () => {
      it('merges newest first by each status time, scheduled ones first', async () => {
        const s = await store();
        await mixed(s);
        expect(ids(await s.articles.list(FOUR))).toEqual(['s3', 'p2', 'r1', 'd0']);
        expect(ids(await s.articles.list(['draft', 'published']))).toEqual(['p2', 'd0']);
      });

      it('pages through every status with one cursor, skipping and repeating nothing', async () => {
        const s = await store();
        await mixed(s);
        for (const [i, at] of ['12:01', '12:02', '12:03', '12:04'].entries()) {
          await s.articles.create(article(`d${String(i + 5)}`), `2026-12-09T${at}:00.000Z`);
        }
        const expected = ['s3', 'p2', 'r1', 'd8', 'd7', 'd6', 'd5', 'd0'];
        for (const limit of [1, 2, 3, 8]) {
          const read = await all((cursor) => s.articles.list(FOUR, { limit, cursor }));
          expect(read.ids).toEqual(expected);
        }
        // A page that takes every item left ends the list: no cursor for an empty page.
        expect((await s.articles.list(FOUR, { limit: 8 })).cursor).toBeUndefined();
      });

      it('lists a status named twice once', async () => {
        const s = await store();
        await mixed(s);
        const read = await all((cursor) =>
          s.articles.list(['draft', 'draft', 'published'], { limit: 1, cursor })
        );
        expect(read.ids).toEqual(['p2', 'd0']);
      });

      it('keeps a single status as it was: scheduled soonest first', async () => {
        const s = await store();
        await s.articles.create(article('a'), T0);
        await act(s, 'a', { type: 'schedule', at: LATER }, T1);
        await s.articles.create(article('b'), T0);
        await act(s, 'b', { type: 'schedule', at: '2027-01-01T09:00:00.000Z' }, T1);
        expect(ids(await s.articles.list('scheduled'))).toEqual(['b', 'a']);
        expect(ids(await s.articles.list(['scheduled']))).toEqual(['a', 'b']);
      });

      it('lists several statuses of pages too', async () => {
        const s = await store();
        await s.pages.create({ id: 'pg1', slug: 'pg1', title: 'One', body, ownerId: 'au-1' }, T0);
        await s.pages.create({ id: 'pg2', slug: 'pg2', title: 'Two', body, ownerId: 'au-1' }, T1);
        const current = await s.pages.get('pg1');
        expect(
          (await s.pages.act('pg1', current?.rev ?? 0, { type: 'publish' }, editor, T2)).ok
        ).toBe(true);
        expect(ids(await s.pages.list(['draft', 'published']))).toEqual(['pg1', 'pg2']);
      });

      it('keeps newest first when one status is cut short by the 1 MB query limit', async () => {
        const s = await store();
        const big = {
          type: 'doc' as const,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(350_000) }] }],
        };
        for (const i of [2, 3, 4, 5, 6]) {
          await s.articles.create(article(`p${String(i)}`), T0);
          await act(s, `p${String(i)}`, { type: 'publish' }, `2026-12-10T00:00:0${String(i)}.000Z`);
        }
        for (const i of [7, 8, 9]) {
          await s.articles.create(
            { ...article(`d${String(i)}`), body: big },
            `2026-12-11T00:00:0${String(i)}.000Z`
          );
        }
        await s.articles.create({ ...article('d10'), body: big }, '2026-12-11T00:00:10.000Z');
        const listed = await all((cursor) =>
          s.articles.list(['draft', 'published'], { limit: 5, cursor })
        );
        expect(listed.ids).toEqual(['d10', 'd9', 'd8', 'd7', 'p6', 'p5', 'p4', 'p3', 'p2']);
      });

      it('refuses no statuses, an unknown status, and a cursor from another list', async () => {
        const s = await store();
        await mixed(s);
        await expect(s.articles.list([])).rejects.toThrow(RangeError);
        await expect(
          s.articles.list(['draft', 'gone'] as unknown as ContentStatus[])
        ).rejects.toThrow(RangeError);
        const merged = (await s.articles.list(FOUR, { limit: 1 })).cursor;
        const single = (await s.articles.list('draft', { limit: 1 })).cursor;
        expect(merged).toBeDefined();
        for (const [statuses, cursor] of [
          [['draft', 'published'], merged],
          [FOUR, single],
          [FOUR, 'not-a-cursor'],
        ] as const) {
          await expect(s.articles.list(statuses, { cursor: cursor ?? '' })).rejects.toThrow(
            RangeError
          );
        }
        await expect(s.articles.list('draft', { cursor: merged ?? '' })).rejects.toThrow(
          RangeError
        );
        await expect(s.pages.list(FOUR, { cursor: merged ?? '' })).rejects.toThrow(RangeError);
        const other = await store();
        await expect(other.articles.list(FOUR, { cursor: merged ?? '' })).rejects.toThrow(
          RangeError
        );
      });
    });

    describe('by author', () => {
      it('lists an author article in every status, newest first, and filters by status', async () => {
        const s = await store();
        await mixed(s);
        await s.articles.create(article('x', ['au-2']), T3);
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['s3', 'p2', 'r1', 'd0']);
        expect(ids(await s.articles.listByAuthor('au-2'))).toEqual(['x']);
        expect(
          ids(await s.articles.listByAuthor('au-1', { statuses: ['draft', 'in_review'] }))
        ).toEqual(['r1', 'd0']);
        const read = await all((cursor) => s.articles.listByAuthor('au-1', { limit: 1, cursor }));
        expect(read.ids).toEqual(['s3', 'p2', 'r1', 'd0']);
        // The archive still lists published articles only.
        expect(ids(await s.articles.listByTerm('author', 'au-1'))).toEqual(['p2']);
      });

      it('follows author changes, status changes and removes', async () => {
        const s = await store();
        await s.articles.create(article('a', ['au-1', 'au-2']), T0);
        expect(ids(await s.articles.listByAuthor('au-2'))).toEqual(['a']);
        expect((await s.articles.update('a', 1, { authorIds: ['au-2'] }, T1)).ok).toBe(true);
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual([]);
        await act(s, 'a', { type: 'submit' }, T2);
        expect(ids(await s.articles.listByAuthor('au-2', { statuses: ['draft'] }))).toEqual([]);
        expect(ids(await s.articles.listByAuthor('au-2', { statuses: ['in_review'] }))).toEqual([
          'a',
        ]);
        expect((await s.articles.remove('a', 3)).ok).toBe(true);
        expect(ids(await s.articles.listByAuthor('au-2'))).toEqual([]);
      });

      it('leaves out an article the index still lists under its old status', async () => {
        const prefix = `lists${String(++n)}`;
        const s = await store(prefix);
        await s.articles.create(article('a'), T0);
        // The entry a lagging index could still hold for a's time in review.
        const names = DEFAULT_KEY_NAMES;
        const key = membershipKey(prefix, 'author', 'au-1', 'other');
        await documentClient().send(
          new PutCommand({
            TableName: tableName,
            Item: {
              [names.pk]: key.pk,
              [names.sk]: key.sk,
              [names.gsi1pk]: `${prefix}#article#author#au-1#in_review`,
              [names.gsi1sk]: `${T1}#a`,
              kind: 'membership',
              articleId: 'a',
            },
          })
        );
        expect(ids(await s.articles.listByAuthor('au-1', { statuses: ['in_review'] }))).toEqual([]);
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['a']);
      });

      it('refuses an unknown status and a cursor from another author', async () => {
        const s = await store();
        await mixed(s);
        await expect(
          s.articles.listByAuthor('au-1', { statuses: ['gone' as ContentStatus] })
        ).rejects.toThrow(RangeError);
        await expect(s.articles.listByAuthor('au-1', { statuses: [] })).rejects.toThrow(RangeError);
        const cursor = (await s.articles.listByAuthor('au-1', { limit: 1 })).cursor ?? '';
        await expect(s.articles.listByAuthor('au-2', { cursor })).rejects.toThrow(RangeError);
        await expect(s.articles.list([...FOUR, 'archived'], { cursor })).rejects.toThrow(
          RangeError
        );
      });
    });

    describe('reindexAuthorMemberships', () => {
      it('indexes unpublished articles saved before authors were indexed in every status', async () => {
        const prefix = `lists${String(++n)}`;
        const s = await store(prefix);
        await mixed(s);
        // Strip the index keys from every author entry but the published one, as
        // an earlier version wrote them.
        const names = DEFAULT_KEY_NAMES;
        for (const id of ['d0', 'r1', 's3']) {
          const key = membershipKey(prefix, 'author', 'au-1', id);
          await documentClient().send(
            new PutCommand({
              TableName: tableName,
              Item: { [names.pk]: key.pk, [names.sk]: key.sk, kind: 'membership', articleId: id },
            })
          );
        }
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['p2']);
        expect(await s.articles.reindexAuthorMemberships()).toEqual({ updated: 3, conflicts: [] });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['s3', 'p2', 'r1', 'd0']);
        // Running it again changes nothing.
        expect(await s.articles.reindexAuthorMemberships()).toEqual({ updated: 3, conflicts: [] });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['s3', 'p2', 'r1', 'd0']);
      });

      it('retries a scheduled article edited while it runs, whose save left its entry alone', async () => {
        const prefix = `lists${String(++n)}`;
        const s = await store(prefix);
        await s.articles.create(article('s3'), T1);
        await act(s, 's3', { type: 'schedule', at: LATER }, T2);
        await unindex(prefix, 's3');
        // Another editor changes the title just before the reindex writes.
        const edit = async () => {
          const current = await s.articles.get('s3');
          expect(
            (await s.articles.update('s3', current?.rev ?? 0, { title: 'Edited' }, T3)).ok
          ).toBe(true);
        };
        expect(await racing(prefix, edit).articles.reindexAuthorMemberships()).toEqual({
          updated: 1,
          conflicts: [],
        });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['s3']);
      });

      it('reports an article that changes before every try, and gets it on the next run', async () => {
        const prefix = `lists${String(++n)}`;
        const s = await store(prefix);
        await s.articles.create(article('s3'), T1);
        await act(s, 's3', { type: 'schedule', at: LATER }, T2);
        await unindex(prefix, 's3');
        let edits = 0;
        const edit = async () => {
          const current = await s.articles.get('s3');
          edits += 1;
          await s.articles.update('s3', current?.rev ?? 0, { title: `Edit ${String(edits)}` }, T3);
        };
        expect(await racing(prefix, edit, 3).articles.reindexAuthorMemberships()).toEqual({
          updated: 0,
          conflicts: ['s3'],
        });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual([]);
        expect(await s.articles.reindexAuthorMemberships()).toEqual({ updated: 1, conflicts: [] });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual(['s3']);
      });

      it('skips an article removed or published before its write', async () => {
        const prefix = `lists${String(++n)}`;
        const s = await store(prefix);
        await s.articles.create(article('d0'), T0);
        await unindex(prefix, 'd0');
        const remove = async () => {
          const current = await s.articles.get('d0');
          expect((await s.articles.remove('d0', current?.rev ?? 0)).ok).toBe(true);
        };
        expect(await racing(prefix, remove).articles.reindexAuthorMemberships()).toEqual({
          updated: 0,
          conflicts: [],
        });
        expect(ids(await s.articles.listByAuthor('au-1'))).toEqual([]);

        await s.articles.create(article('s3'), T1);
        await act(s, 's3', { type: 'schedule', at: LATER }, T2);
        await unindex(prefix, 's3');
        const publish = () => act(s, 's3', { type: 'publish' }, T3);
        expect(await racing(prefix, publish).articles.reindexAuthorMemberships()).toEqual({
          updated: 0,
          conflicts: [],
        });
        expect(ids(await s.articles.listByAuthor('au-1', { statuses: ['published'] }))).toEqual([
          's3',
        ]);
      });
    });
  }
);
