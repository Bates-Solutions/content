import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeleteCommand, GetCommand, PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore, NewArticle } from '../index.js';
import { createContentStore } from '../index.js';
import { DEFAULT_KEY_NAMES, workingKey } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-20T10:00:00.000Z';
const T1 = '2026-12-20T11:00:00.000Z';
const T2 = '2026-12-20T12:00:00.000Z';
const T3 = '2026-12-20T13:00:00.000Z';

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

/** A store on `prefix` (a fresh one by default) holding author au-1. */
async function store(
  prefix = `working${String(++n)}`,
  client: DynamoDBDocumentClient = documentClient()
): Promise<ContentStore> {
  const s = createContentStore({ client, tableName, prefix });
  if ((await s.authors.get('au-1')) === undefined) {
    await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  }
  return s;
}

/** Whether a working copy record is in the table at all, whatever its incarnation. */
async function stored(prefix: string, id: string): Promise<boolean> {
  const key = workingKey(prefix, 'article', id);
  const out = await documentClient().send(
    new GetCommand({
      TableName: tableName,
      Key: { [DEFAULT_KEY_NAMES.pk]: key.pk, [DEFAULT_KEY_NAMES.sk]: key.sk },
      ConsistentRead: true,
    })
  );
  return out.Item !== undefined;
}

describe.skipIf(endpoint === undefined)('working copies (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  it('saves changes apart from the item, the newest save replacing the last', async () => {
    const s = await store();
    await s.articles.create(article('a1', { excerpt: 'Short' }), T0);
    expect((await s.articles.act('a1', 1, { type: 'publish' }, author, T0)).ok).toBe(true);

    const first = await s.articles.saveWorking('a1', 2, { title: 'Draft one' }, 'au-1', T1);
    expect(first).toEqual({
      ok: true,
      value: {
        changes: { title: 'Draft one' },
        baseRev: 2,
        savedAt: T1,
        savedBy: 'au-1',
        saveId: expect.any(String) as string,
      },
    });
    const second = await s.articles.saveWorking(
      'a1',
      2,
      { title: 'Draft two', excerpt: null },
      'ed-1',
      T2
    );
    expect(await s.articles.getWorking('a1')).toEqual({
      changes: { title: 'Draft two', excerpt: null },
      baseRev: 2,
      savedAt: T2,
      savedBy: 'ed-1',
      saveId: second.ok ? second.value.saveId : '',
    });
    expect(second.ok && first.ok && second.value.saveId !== first.value.saveId).toBe(true);

    // The live item and its lists are as they were.
    const live = await s.articles.get('a1');
    expect(live).toMatchObject({ rev: 2, item: { title: 'Title a1', excerpt: 'Short' } });
    expect((await s.articles.list('published')).items.map((a) => a.item.title)).toEqual([
      'Title a1',
    ]);
    expect(await s.articles.getBySlug('a1')).toMatchObject({ item: { title: 'Title a1' } });
  });

  it('refuses a save for an item that is not there, and keeps none', async () => {
    const prefix = `working${String(++n)}`;
    const s = await store(prefix);
    expect(await s.articles.saveWorking('gone', 1, { title: 'X' }, 'au-1', T1)).toEqual({
      ok: false,
      error: 'not_found',
    });
    await s.articles.create(article('a1'), T0);
    expect((await s.articles.remove('a1', 1)).ok).toBe(true);
    expect(await s.articles.saveWorking('a1', 1, { title: 'X' }, 'au-1', T1)).toEqual({
      ok: false,
      error: 'not_found',
    });
    expect(await stored(prefix, 'gone')).toBe(false);
    expect(await stored(prefix, 'a1')).toBe(false);
  });

  it('applies the copy as an update, keeps the version it replaces and drops the copy', async () => {
    const prefix = `working${String(++n)}`;
    const s = await store(prefix);
    await s.articles.create(article('a1', { excerpt: 'Short' }), T0);
    expect((await s.articles.act('a1', 1, { type: 'publish' }, author, T0)).ok).toBe(true);
    await s.articles.saveWorking('a1', 2, { title: 'New', slug: 'new', excerpt: null }, 'au-1', T1);

    const applied = await s.articles.applyWorking('a1', 2, T2);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.value.rev).toBe(3);
    expect(applied.value.item).toMatchObject({
      title: 'New',
      slug: 'new',
      status: 'published',
      publishedAt: T0,
      updatedAt: T2,
    });
    expect(applied.value.item).not.toHaveProperty('excerpt');
    expect(await s.articles.getWorking('a1')).toBeUndefined();
    expect(await stored(prefix, 'a1')).toBe(false);
    expect((await s.articles.history('a1')).items).toMatchObject([{ rev: 2, title: 'Title a1' }]);
    // The old slug redirects, as after any update.
    expect(await s.articles.resolveSlug('a1')).toMatchObject({
      moved: true,
      item: { slug: 'new' },
    });
  });

  it('refuses to apply over a newer item, a copy from another rev, or no copy', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    expect(await s.articles.applyWorking('a1', 1, T1)).toEqual({ ok: false, error: 'not_found' });

    await s.articles.saveWorking('a1', 1, { title: 'From rev 1' }, 'au-1', T1);
    expect((await s.articles.update('a1', 1, { title: 'Someone else' }, T1)).ok).toBe(true);
    expect(await s.articles.applyWorking('a1', 1, T2)).toEqual({ ok: false, error: 'conflict' });
    // At the item's rev now, the copy was still made from rev 1.
    expect(await s.articles.applyWorking('a1', 2, T2)).toEqual({ ok: false, error: 'conflict' });
    expect((await s.articles.get('a1'))?.item.title).toBe('Someone else');
    // Saved again from rev 2, it applies.
    await s.articles.saveWorking('a1', 2, { title: 'Rebased' }, 'au-1', T2);
    expect((await s.articles.applyWorking('a1', 2, T3)).ok).toBe(true);
    expect(await s.articles.applyWorking('gone', 1, T3)).toEqual({ ok: false, error: 'not_found' });
  });

  it('refuses to apply when a newer save lands meanwhile, keeping that save', async () => {
    const prefix = `working${String(++n)}`;
    const s = await store(prefix);
    await s.articles.create(article('a1'), T0);
    await s.articles.saveWorking('a1', 1, { title: 'Older' }, 'au-1', T1);

    const real = documentClient();
    let raced = false;
    const client = {
      send: async (command: unknown) => {
        if (command instanceof TransactWriteCommand && !raced) {
          raced = true;
          await s.articles.saveWorking('a1', 1, { title: 'Newer' }, 'ed-1', T2);
        }
        return real.send(command as PutCommand);
      },
    } as unknown as DynamoDBDocumentClient;
    const racing = await store(prefix, client);

    expect(await racing.articles.applyWorking('a1', 1, T3)).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await s.articles.get('a1'))?.rev).toBe(1);
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'Newer' });
  });

  it('keeps the copy when its changes are refused, so they can be fixed', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    await s.articles.create(article('a2'), T0);
    await s.articles.saveWorking('a1', 1, { title: '' }, 'au-1', T1);
    expect(await s.articles.applyWorking('a1', 1, T2)).toMatchObject({
      ok: false,
      error: 'invalid',
    });
    await s.articles.saveWorking('a1', 1, { slug: 'a2' }, 'au-1', T2);
    expect(await s.articles.applyWorking('a1', 1, T2)).toEqual({ ok: false, error: 'slug_taken' });
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ slug: 'a2' });
  });

  it('leaves the copy alone through workflow actions and scheduled publishing', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    await s.articles.saveWorking('a1', 1, { title: 'Pending' }, 'au-1', T0);
    expect((await s.articles.act('a1', 1, { type: 'schedule', at: T1 }, author, T0)).ok).toBe(true);
    expect(await s.articles.publishDue(T2)).toEqual({ published: ['a1'], failed: [] });
    // Published with the saved content, not the working copy.
    expect((await s.articles.get('a1'))?.item).toMatchObject({
      title: 'Title a1',
      status: 'published',
    });
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'Pending' });
  });

  it('discards the copy, and drops it when the item is removed', async () => {
    const prefix = `working${String(++n)}`;
    const s = await store(prefix);
    await s.articles.create(article('a1'), T0);
    await s.articles.saveWorking('a1', 1, { title: 'X' }, 'au-1', T1);
    expect(await s.articles.discardWorking('a1')).toEqual({ ok: true, value: null });
    expect(await s.articles.getWorking('a1')).toBeUndefined();
    expect(await s.articles.discardWorking('a1')).toEqual({ ok: true, value: null });

    await s.articles.saveWorking('a1', 1, { title: 'Y' }, 'au-1', T1);
    expect((await s.articles.remove('a1', 1)).ok).toBe(true);
    expect(await stored(prefix, 'a1')).toBe(false);
  });

  it('discards only the save named, keeping a newer one', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    const seen = await s.articles.saveWorking('a1', 1, { title: 'Seen' }, 'au-1', T1);
    const newer = await s.articles.saveWorking('a1', 1, { title: 'Newer' }, 'ed-1', T2);
    if (!seen.ok || !newer.ok) throw new Error('saves failed');

    expect(await s.articles.discardWorking('a1', seen.value.saveId)).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'Newer' });
    expect(await s.articles.discardWorking('a1', newer.value.saveId)).toEqual({
      ok: true,
      value: null,
    });
    expect(await s.articles.getWorking('a1')).toBeUndefined();
    // Already gone is done, not a conflict.
    expect(await s.articles.discardWorking('a1', newer.value.saveId)).toEqual({
      ok: true,
      value: null,
    });
  });

  it('applies only the save named, refusing one the client has not seen', async () => {
    const s = await store();
    await s.articles.create(article('a1'), T0);
    const seen = await s.articles.saveWorking('a1', 1, { title: 'Seen' }, 'au-1', T1);
    const unseen = await s.articles.saveWorking('a1', 1, { title: 'Unseen' }, 'ed-1', T2);
    if (!seen.ok || !unseen.ok) throw new Error('saves failed');

    expect(await s.articles.applyWorking('a1', 1, T3, seen.value.saveId)).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await s.articles.get('a1'))?.item.title).toBe('Title a1');
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'Unseen' });
    const applied = await s.articles.applyWorking('a1', 1, T3, unseen.value.saveId);
    expect(applied).toMatchObject({ ok: true, value: { rev: 2, item: { title: 'Unseen' } } });
  });

  it('retries a discard that meets a write to the item in flight', async () => {
    const prefix = `working${String(++n)}`;
    const plain = await store(prefix);
    await plain.articles.create(article('a1'), T0);
    await plain.articles.saveWorking('a1', 1, { title: 'X' }, 'au-1', T1);
    let refusals = 2;
    const real = documentClient();
    const client = {
      send: (command: unknown) => {
        if (command instanceof DeleteCommand && refusals > 0) {
          refusals -= 1;
          return Promise.reject(
            Object.assign(new Error('in flight'), { name: 'TransactionConflictException' })
          );
        }
        return real.send(command as GetCommand);
      },
    } as unknown as DynamoDBDocumentClient;
    const s = await store(prefix, client);
    expect(await s.articles.discardWorking('a1')).toEqual({ ok: true, value: null });
    expect(refusals).toBe(0);
    expect(await s.articles.getWorking('a1')).toBeUndefined();

    await plain.articles.saveWorking('a1', 1, { title: 'Y' }, 'au-1', T1);
    refusals = 3;
    expect(await s.articles.discardWorking('a1')).toEqual({ ok: false, error: 'conflict' });
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'Y' });
  });

  it('retries a save that meets a write to the item in flight', async () => {
    const prefix = `working${String(++n)}`;
    await (await store(prefix)).articles.create(article('a1'), T0);
    let refusals = 2;
    const real = documentClient();
    const client = {
      send: (command: unknown) => {
        if (command instanceof TransactWriteCommand && refusals > 0) {
          refusals -= 1;
          return Promise.reject(
            Object.assign(new Error('cancelled'), {
              name: 'TransactionCanceledException',
              CancellationReasons: [{ Code: 'TransactionConflict' }, { Code: 'None' }],
            })
          );
        }
        return real.send(command as PutCommand);
      },
    } as unknown as DynamoDBDocumentClient;
    const s = await store(prefix, client);
    expect((await s.articles.saveWorking('a1', 1, { title: 'X' }, 'au-1', T1)).ok).toBe(true);
    expect(refusals).toBe(0);

    refusals = 3;
    expect(await s.articles.saveWorking('a1', 1, { title: 'Y' }, 'au-1', T1)).toEqual({
      ok: false,
      error: 'conflict',
    });
    expect((await s.articles.getWorking('a1'))?.changes).toEqual({ title: 'X' });
  });

  it('reports a plain write that meets a transaction in flight as a conflict', async () => {
    const prefix = `working${String(++n)}`;
    // A page's actions are a lone Put: an article's move its author memberships too.
    const page = { id: 'p1', slug: 'p1', title: 'Page', body, ownerId: 'au-1' };
    expect((await (await store(prefix)).pages.create(page, T0)).ok).toBe(true);
    const real = documentClient();
    const client = {
      send: (command: unknown) =>
        command instanceof PutCommand
          ? Promise.reject(
              Object.assign(new Error('in flight'), { name: 'TransactionConflictException' })
            )
          : real.send(command as GetCommand),
    } as unknown as DynamoDBDocumentClient;
    const s = await store(prefix, client);
    expect(await s.pages.act('p1', 1, { type: 'submit' }, author, T1)).toEqual({
      ok: false,
      error: 'conflict',
    });
  });

  it("shows a reused id none of a removed item's copy", async () => {
    const prefix = `working${String(++n)}`;
    const s = await store(prefix);
    const key = workingKey(prefix, 'article', 'a1');
    // A copy left behind, as an older library or a failed cleanup could leave one.
    await documentClient().send(
      new PutCommand({
        TableName: tableName,
        Item: {
          [DEFAULT_KEY_NAMES.pk]: key.pk,
          [DEFAULT_KEY_NAMES.sk]: key.sk,
          kind: 'working',
          working: { changes: { title: 'Old' }, baseRev: 1, savedAt: T0, savedBy: 'x', save: 's' },
          incarnation: 'earlier',
        },
      })
    );
    await s.articles.create(article('a1'), T1);
    expect(await s.articles.getWorking('a1')).toBeUndefined();
    expect(await s.articles.applyWorking('a1', 1, T2)).toEqual({ ok: false, error: 'not_found' });
  });

  it('works for pages too', async () => {
    const s = await store();
    await s.pages.create({ id: 'p1', slug: 'about', title: 'About', body, ownerId: 'au-1' }, T0);
    await s.pages.saveWorking('p1', 1, { title: 'About us' }, 'au-1', T1);
    const applied = await s.pages.applyWorking('p1', 1, T2);
    expect(applied).toMatchObject({ ok: true, value: { rev: 2, item: { title: 'About us' } } });
    expect(await s.pages.getWorking('p1')).toBeUndefined();
  });
});
