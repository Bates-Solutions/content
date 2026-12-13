import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GetCommand, PutCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore, Resolved, StoreResult } from '../index.js';
import { createContentStore } from '../index.js';
import { DEFAULT_KEY_NAMES, itemKey } from '../keys.js';
import type { ItemKind, TermKind } from '../keys.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-10T12:00:00.000Z';
const author: Actor = { authorId: 'au-1', role: 'author' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

/** A store on `prefix`, optionally running `between` once before its first transaction. */
function storeOn(prefix: string, between?: () => Promise<unknown>): ContentStore {
  const real = documentClient();
  let pending = between;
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

/** A store on `prefix` that runs `between` once, just after its first read by key. */
function afterFirstGet(prefix: string, between: () => Promise<unknown>): ContentStore {
  const real = documentClient();
  let pending: (() => Promise<unknown>) | undefined = between;
  const client = {
    send: async (command: unknown) => {
      const out: unknown = await real.send(command as PutCommand);
      if (pending !== undefined && command instanceof GetCommand) {
        const run = pending;
        pending = undefined;
        await run();
      }
      return out;
    },
  } as unknown as DynamoDBDocumentClient;
  return createContentStore({ client, tableName, prefix });
}

/** What the tests need from one kind of repository, whatever its signatures. */
interface Subject {
  /** Creates the item, published where the kind has a workflow. */
  create(s: ContentStore, id: string, slug: string): Promise<StoreResult<unknown>>;
  rename(s: ContentStore, id: string, slug: string): Promise<StoreResult<unknown>>;
  remove(s: ContentStore, id: string): Promise<StoreResult<null>>;
  resolve(s: ContentStore, slug: string): Promise<Resolved<{ id: string }> | undefined>;
  getBySlug(s: ContentStore, slug: string): Promise<{ item: { id: string } } | undefined>;
}

async function published(
  created: StoreResult<{ rev: number }>,
  act: (rev: number) => Promise<StoreResult<unknown>>
): Promise<StoreResult<unknown>> {
  return created.ok ? act(created.value.rev) : created;
}

const subjects: Record<string, Subject> = {
  article: {
    create: async (s, id, slug) =>
      published(
        await s.articles.create(
          {
            id,
            slug,
            title: id,
            body,
            authorIds: ['au-1'],
            categoryIds: [],
            tagIds: [],
            ownerId: 'au-1',
          },
          T0
        ),
        (rev) => s.articles.act(id, rev, { type: 'publish' }, author, T0)
      ),
    rename: async (s, id, slug) =>
      s.articles.update(id, (await s.articles.get(id))?.rev ?? 0, { slug }, T0),
    remove: async (s, id) => s.articles.remove(id, (await s.articles.get(id))?.rev ?? 0),
    resolve: (s, slug) => s.articles.resolveSlug(slug),
    getBySlug: (s, slug) => s.articles.getBySlug(slug),
  },
  page: {
    create: async (s, id, slug) =>
      published(await s.pages.create({ id, slug, title: id, body, ownerId: 'au-1' }, T0), (rev) =>
        s.pages.act(id, rev, { type: 'publish' }, author, T0)
      ),
    rename: async (s, id, slug) =>
      s.pages.update(id, (await s.pages.get(id))?.rev ?? 0, { slug }, T0),
    remove: async (s, id) => s.pages.remove(id, (await s.pages.get(id))?.rev ?? 0),
    resolve: (s, slug) => s.pages.resolveSlug(slug),
    getBySlug: (s, slug) => s.pages.getBySlug(slug),
  },
  category: {
    create: (s, id, slug) => s.categories.create({ id, slug, name: id }),
    rename: async (s, id, slug) =>
      s.categories.update(id, (await s.categories.get(id))?.rev ?? 0, { slug }),
    remove: async (s, id) => s.categories.remove(id, (await s.categories.get(id))?.rev ?? 0),
    resolve: (s, slug) => s.categories.resolveSlug(slug),
    getBySlug: (s, slug) => s.categories.getBySlug(slug),
  },
  tag: {
    create: (s, id, slug) => s.tags.create({ id, slug, name: id }),
    rename: async (s, id, slug) => s.tags.update(id, (await s.tags.get(id))?.rev ?? 0, { slug }),
    remove: async (s, id) => s.tags.remove(id, (await s.tags.get(id))?.rev ?? 0),
    resolve: (s, slug) => s.tags.resolveSlug(slug),
    getBySlug: (s, slug) => s.tags.getBySlug(slug),
  },
  author: {
    create: (s, id, slug) => s.authors.create({ id, slug, name: id }),
    rename: async (s, id, slug) =>
      s.authors.update(id, (await s.authors.get(id))?.rev ?? 0, { slug }),
    remove: async (s, id) => s.authors.remove(id, (await s.authors.get(id))?.rev ?? 0),
    resolve: (s, slug) => s.authors.resolveSlug(slug),
    getBySlug: (s, slug) => s.authors.getBySlug(slug),
  },
};

/** The id and `moved` the slug resolves to, or undefined. */
async function at(
  subject: Subject,
  s: ContentStore,
  slug: string
): Promise<{ id: string; moved: boolean } | undefined> {
  const found = await subject.resolve(s, slug);
  return found === undefined ? undefined : { id: found.item.id, moved: found.moved };
}

/** A fresh site holding the author the article fixtures credit. */
async function site(): Promise<{ prefix: string; s: ContentStore }> {
  const prefix = `redirects${String(++n)}`;
  const s = storeOn(prefix);
  await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  return { prefix, s };
}

describe.skipIf(endpoint === undefined)('slug-change redirects (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  describe.each(Object.entries(subjects))('%s', (kind, subject) => {
    it('resolves an old slug to the item, moved, and the new one in place', async () => {
      const { s } = await site();
      expect((await subject.create(s, 'x1', 'old')).ok).toBe(true);
      expect((await subject.rename(s, 'x1', 'new')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x1', moved: true });
      expect(await at(subject, s, 'new')).toEqual({ id: 'x1', moved: false });
      // getBySlug keeps to live claims.
      expect(await subject.getBySlug(s, 'old')).toBeUndefined();
      expect((await subject.getBySlug(s, 'new'))?.item.id).toBe('x1');
    });

    it('resolves every old slug straight to the item after two renames', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'first');
      await subject.rename(s, 'x1', 'second');
      await subject.rename(s, 'x1', 'third');
      expect(await at(subject, s, 'first')).toEqual({ id: 'x1', moved: true });
      expect(await at(subject, s, 'second')).toEqual({ id: 'x1', moved: true });
      expect(await at(subject, s, 'third')).toEqual({ id: 'x1', moved: false });
    });

    it('makes an old slug live again when the item takes it back', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      expect((await subject.rename(s, 'x1', 'old')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x1', moved: false });
      expect(await at(subject, s, 'new')).toEqual({ id: 'x1', moved: true });
      expect((await subject.getBySlug(s, 'old'))?.item.id).toBe('x1');
    });

    it('lets another item take over a retired slug, which drops the redirect', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      expect((await subject.create(s, 'x2', 'old')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x2', moved: false });
      // The live claim is x2's now, so x1 can't take it back.
      expect(await subject.rename(s, 'x1', 'old')).toEqual({ ok: false, error: 'slug_taken' });
    });

    it('lets an update take over a retired slug too', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      await subject.create(s, 'x2', 'other');
      expect((await subject.rename(s, 'x2', 'old')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x2', moved: false });
      expect(await at(subject, s, 'other')).toEqual({ id: 'x2', moved: true });
    });

    it('still refuses a slug another item holds live', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'taken');
      expect(await subject.create(s, 'x2', 'taken')).toEqual({ ok: false, error: 'slug_taken' });
      await subject.create(s, 'x2', 'mine');
      expect(await subject.rename(s, 'x2', 'taken')).toEqual({ ok: false, error: 'slug_taken' });
    });

    it('resolves nothing for a removed item, and frees its old slugs', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      expect((await subject.remove(s, 'x1')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toBeUndefined();
      expect(await at(subject, s, 'new')).toBeUndefined();
      expect((await subject.create(s, 'x2', 'old')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x2', moved: false });
    });

    it('keeps a removed item old slugs from leading to a later item with its id', async () => {
      const { s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      await subject.remove(s, 'x1');
      expect((await subject.create(s, 'x1', 'unrelated')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toBeUndefined();
      expect(await at(subject, s, 'new')).toBeUndefined();
      // The new item's own slugs work as usual, and its incarnation stays internal.
      await subject.rename(s, 'x1', 'later');
      expect(await at(subject, s, 'unrelated')).toEqual({ id: 'x1', moved: true });
      const found = await subject.resolve(s, 'later');
      expect(found?.item).not.toHaveProperty('incarnation');
      // Taking an old slug of the removed item is a takeover: it is live for the new one.
      expect((await subject.rename(s, 'x1', 'old')).ok).toBe(true);
      expect(await at(subject, s, 'old')).toEqual({ id: 'x1', moved: false });
    });

    it('resolves nothing when the item moves between the claim read and the item read', async () => {
      const { prefix, s } = await site();
      await subject.create(s, 'x1', 'old');
      // The claim reads as live; the item has moved on by the time it is read.
      const late = afterFirstGet(prefix, () => subject.rename(s, 'x1', 'new'));
      expect(await subject.resolve(late, 'old')).toBeUndefined();
      expect(await at(subject, s, 'old')).toEqual({ id: 'x1', moved: true });
    });

    it('resolves a live slug after an older writer drops the incarnation', async () => {
      const { prefix, s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'now');
      // A writer from before 0.4 rewrites the item without its incarnation.
      const key = itemKey(prefix, kind as ItemKind | TermKind, 'x1');
      await documentClient().send(
        new UpdateCommand({
          TableName: tableName,
          Key: { [DEFAULT_KEY_NAMES.pk]: key.pk, [DEFAULT_KEY_NAMES.sk]: key.sk },
          UpdateExpression: 'REMOVE incarnation',
        })
      );
      expect(await at(subject, s, 'now')).toEqual({ id: 'x1', moved: false });
      // Its retired claims can no longer show they are its own, so they lead nowhere.
      expect(await at(subject, s, 'old')).toBeUndefined();
    });

    it.each([
      ['a takeover racing a revival', 'takeover'],
      ['a revival racing a takeover', 'revival'],
    ])('lets only one side win %s', async (_label, first) => {
      const { prefix, s } = await site();
      await subject.create(s, 'x1', 'old');
      await subject.rename(s, 'x1', 'new');
      const takeover = (store: ContentStore) => subject.create(store, 'x2', 'old');
      const revival = (store: ContentStore) => subject.rename(store, 'x1', 'old');
      // The second writer reads before the first lands, and writes after it.
      const [winner, loser] = first === 'takeover' ? [takeover, revival] : [revival, takeover];
      const late = storeOn(prefix, () => winner(s));
      expect(await loser(late)).toEqual({ ok: false, error: 'slug_taken' });
      const winnerId = first === 'takeover' ? 'x2' : 'x1';
      expect(await at(subject, s, 'old')).toEqual({ id: winnerId, moved: false });
    });
  });

  describe('items with a workflow', () => {
    it('resolves an old slug only while the article is published', async () => {
      const { s } = await site();
      await subjects['article']?.create(s, 'a1', 'old');
      await s.articles.update('a1', 2, { slug: 'new' }, T0);
      expect((await s.articles.resolveSlug('old'))?.moved).toBe(true);
      await s.articles.act('a1', 3, { type: 'unpublish' }, author, T0);
      expect(await s.articles.resolveSlug('old')).toBeUndefined();
      // The live slug still finds the draft, as getBySlug does.
      expect(await s.articles.resolveSlug('new')).toMatchObject({ moved: false });
    });

    it('resolves a page old parent and slug to the page, only while it is published', async () => {
      const { s } = await site();
      for (const id of ['p1', 'p2']) {
        await s.pages.create({ id, slug: id, title: id, body, ownerId: 'au-1' }, T0);
      }
      await s.pages.create(
        { id: 'c1', slug: 'child', title: 'c1', body, ownerId: 'au-1', parentId: 'p1' },
        T0
      );
      await s.pages.act('c1', 1, { type: 'publish' }, author, T0);
      expect((await s.pages.update('c1', 2, { parentId: 'p2' }, T0)).ok).toBe(true);
      expect(await s.pages.resolveSlug('child', 'p1')).toMatchObject({
        item: { id: 'c1' },
        moved: true,
      });
      expect(await s.pages.resolveSlug('child', 'p2')).toMatchObject({
        item: { id: 'c1' },
        moved: false,
      });
      expect(await s.pages.getBySlug('child', 'p1')).toBeUndefined();
      await s.pages.act('c1', 3, { type: 'unpublish' }, author, T0);
      expect(await s.pages.resolveSlug('child', 'p1')).toBeUndefined();
    });
  });
});
