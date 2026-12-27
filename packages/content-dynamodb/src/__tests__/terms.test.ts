import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PutCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { MAX_CATEGORY_DEPTH } from '@bates-solutions/content-core';
import type { Category } from '@bates-solutions/content-core';
import type { ContentStore } from '../index.js';
import { createContentStore } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

/** A store on a fresh prefix, so tests share the table without seeing each other. */
function store(prefix = `terms${String(++n)}`): ContentStore {
  return createContentStore({ client: documentClient(), tableName, prefix });
}

/**
 * A store whose client runs `between` once, just before its first command of
 * the given type: another writer landing between the store's reads and write.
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
  return createContentStore({ client, tableName, prefix });
}

function category(id: string, parentId?: string, name = `Category ${id}`): Category {
  return { id, slug: id, name, ...(parentId === undefined ? {} : { parentId }) };
}

/** Creates c1 under the top level, c2 under c1, and so on: c<depth> sits at `depth`. */
async function chain(s: ContentStore, depth: number, tag = 'c'): Promise<void> {
  for (let i = 1; i <= depth; i += 1) {
    const parent = i === 1 ? undefined : `${tag}${String(i - 1)}`;
    const created = await s.categories.create(category(`${tag}${String(i)}`, parent));
    expect(created.ok).toBe(true);
  }
}

async function childIds(s: ContentStore, parentId: string | undefined): Promise<string[]> {
  return (await s.categories.children(parentId, { limit: 100 })).items.map((c) => c.item.id);
}

describe.skipIf(endpoint === undefined)('term repositories (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  describe.each([
    ['tags', { id: 't1', slug: 'news', name: 'News' }, { name: 'Latest' }, 'description'],
    [
      'authors',
      { id: 'au1', slug: 'jo', name: 'Jo', userId: 'user-1' },
      { name: 'Jo Bloggs', bio: 'Writes' },
      'bio',
    ],
    [
      'categories',
      { id: 'c1', slug: 'recipes', name: 'Recipes' },
      { description: 'Food' },
      'description',
    ],
  ] as const)('%s', (repo, input, changes, optional) => {
    it('creates, reads by id and slug, updates, and removes', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      const created = await terms.create(input);
      expect(created).toEqual({ ok: true, value: { item: input, rev: 1 } });
      expect(await terms.get(input.id)).toEqual({ item: input, rev: 1 });
      expect(await terms.getBySlug(input.slug)).toEqual({ item: input, rev: 1 });
      expect(await terms.get('missing')).toBeUndefined();
      expect(await terms.getBySlug('missing')).toBeUndefined();

      const updated = await terms.update(input.id, 1, changes);
      expect(updated).toEqual({ ok: true, value: { item: { ...input, ...changes }, rev: 2 } });
      expect(await terms.update(input.id, 1, changes)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect(await terms.update('missing', 1, changes)).toEqual({
        ok: false,
        error: 'not_found',
      });

      const moved = await terms.update(input.id, 2, { slug: 'renamed' });
      expect(moved.ok && moved.value.rev).toBe(3);
      expect(await terms.getBySlug(input.slug)).toBeUndefined();
      expect((await terms.getBySlug('renamed'))?.item.id).toBe(input.id);

      expect(await terms.remove(input.id, 2)).toEqual({ ok: false, error: 'conflict' });
      expect(await terms.remove('missing', 1)).toEqual({ ok: false, error: 'not_found' });
      expect(await terms.remove(input.id, 3)).toEqual({ ok: true, value: null });
      expect(await terms.get(input.id)).toBeUndefined();
      expect(await terms.getBySlug('renamed')).toBeUndefined();
      // The slug is free again.
      expect((await terms.create({ ...input, id: 'other', slug: 'renamed' })).ok).toBe(true);
    });

    it('carries revisions on past a removed id, so a stale rev never reaches the new term', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      await terms.create(input);
      expect((await terms.remove(input.id, 1)).ok).toBe(true);
      expect(await terms.update(input.id, 2, changes)).toEqual({
        ok: false,
        error: 'not_found',
      });
      expect(await terms.resolveSlug(input.slug)).toBeUndefined();
      expect((await terms.list()).items).toEqual([]);
      const again = await terms.create(input);
      expect(again).toEqual({ ok: true, value: { item: input, rev: 3 } });
      expect(await terms.update(input.id, 1, changes)).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect(await terms.remove(input.id, 1)).toEqual({ ok: false, error: 'conflict' });
      expect(await terms.get(input.id)).toEqual({ item: input, rev: 3 });
      expect((await terms.list()).items).toEqual([{ item: input, rev: 3 }]);
      expect(await terms.create(input)).toEqual({ ok: false, error: 'exists' });
    });

    it('clears an optional field set to undefined', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      const created = await terms.create({ ...input, [optional]: 'x' });
      expect(created.ok && optional in created.value.item).toBe(true);
      const cleared = await terms.update(input.id, 1, { [optional]: undefined });
      expect(cleared.ok && optional in cleared.value.item).toBe(false);
      expect(await terms.get(input.id)).toEqual(cleared.ok && cleared.value);
    });

    it('refuses a duplicate id or slug, and a taken slug on update', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      await terms.create(input);
      expect(await terms.create({ ...input, slug: 'fresh' })).toEqual({
        ok: false,
        error: 'exists',
      });
      expect(await terms.create({ ...input, id: 'other' })).toEqual({
        ok: false,
        error: 'slug_taken',
      });
      expect(await terms.get('other')).toBeUndefined();
      expect(await terms.getBySlug('fresh')).toBeUndefined();

      await terms.create({ ...input, id: 'second', slug: 'second' });
      expect(await terms.update('second', 1, { slug: input.slug })).toEqual({
        ok: false,
        error: 'slug_taken',
      });
      expect((await terms.get('second'))?.rev).toBe(1);
      expect((await terms.getBySlug('second'))?.item.id).toBe('second');
    });

    it('reports schema issues instead of writing', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      const bad = await terms.create({ ...input, name: '' });
      expect(!bad.ok && bad.error).toBe('invalid');
      expect(await terms.get(input.id)).toBeUndefined();
      await terms.create(input);
      const badUpdate = await terms.update(input.id, 1, { slug: 'Not A Slug' });
      expect(!badUpdate.ok && badUpdate.error).toBe('invalid');
    });

    it('refuses an update when another write lands between its read and write', async () => {
      const prefix = `terms${String(++n)}`;
      const terms = store(prefix)[repo] as unknown as ContentStore['tags'];
      await terms.create(input);
      // Categories always write their children entry too, in a transaction.
      const type = repo === 'categories' ? TransactWriteCommand : PutCommand;
      const raced = racing(prefix, type, () => terms.update(input.id, 1, { name: 'Theirs' }))[
        repo
      ] as unknown as ContentStore['tags'];
      expect(await raced.update(input.id, 1, { name: 'Mine' })).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await terms.get(input.id))?.item.name).toBe('Theirs');
    });

    // Categories always write in a transaction (their children entry), so never a lone Put.
    it.skipIf(repo === 'categories')(
      'reports a write that meets a transaction in flight as a conflict',
      async () => {
        const prefix = `terms${String(++n)}`;
        const terms = store(prefix)[repo] as unknown as ContentStore['tags'];
        await terms.create(input);
        const real = documentClient();
        const client = {
          send: (command: unknown) =>
            command instanceof PutCommand
              ? Promise.reject(
                  Object.assign(new Error('in flight'), { name: 'TransactionConflictException' })
                )
              : real.send(command as PutCommand),
        } as unknown as DynamoDBDocumentClient;
        const busy = createContentStore({ client, tableName, prefix })[
          repo
        ] as unknown as ContentStore['tags'];
        expect(await busy.update(input.id, 1, { name: 'Mine' })).toEqual({
          ok: false,
          error: 'conflict',
        });
      }
    );

    it('refuses a slug move when another write lands between its read and write', async () => {
      const prefix = `terms${String(++n)}`;
      const terms = store(prefix)[repo] as unknown as ContentStore['tags'];
      await terms.create(input);
      const raced = racing(prefix, TransactWriteCommand, () =>
        terms.update(input.id, 1, { name: 'Theirs' })
      )[repo] as unknown as ContentStore['tags'];
      expect(await raced.update(input.id, 1, { slug: 'mine' })).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect(await terms.getBySlug('mine')).toBeUndefined();
      expect((await terms.getBySlug(input.slug))?.item.name).toBe('Theirs');
    });

    it('refuses a remove when another write lands between its read and write', async () => {
      const prefix = `terms${String(++n)}`;
      const terms = store(prefix)[repo] as unknown as ContentStore['tags'];
      await terms.create(input);
      const raced = racing(prefix, TransactWriteCommand, () =>
        terms.update(input.id, 1, { name: 'Theirs' })
      )[repo] as unknown as ContentStore['tags'];
      expect(await raced.remove(input.id, 1)).toEqual({ ok: false, error: 'conflict' });
      expect((await terms.getBySlug(input.slug))?.item.name).toBe('Theirs');
    });

    it('lists by name, ignoring case, a page at a time', async () => {
      const terms = store()[repo] as unknown as ContentStore['tags'];
      for (const [id, name] of [
        ['x3', 'cherry'],
        ['x1', 'Banana'],
        ['x2', 'apple'],
        ['x0', 'banana'],
        ['x4', 'Apple Pie'],
      ] as const) {
        await terms.create({ ...input, id, slug: id, name });
      }
      const first = await terms.list({ limit: 3 });
      expect(first.items.map((t) => t.item.id)).toEqual(['x2', 'x4', 'x0']);
      expect(first.items[0]).toEqual({
        item: { ...input, id: 'x2', slug: 'x2', name: 'apple' },
        rev: 1,
      });
      const second = await terms.list({ limit: 3, cursor: first.cursor });
      expect(second.items.map((t) => t.item.id)).toEqual(['x1', 'x3']);
      expect(second.cursor).toBeUndefined();

      // A rename moves the term in the list.
      await terms.update('x3', 1, { name: 'Aardvark' });
      expect((await terms.list()).items.map((t) => t.item.id)).toEqual([
        'x3',
        'x2',
        'x4',
        'x0',
        'x1',
      ]);

      await expect(terms.list({ cursor: 'nonsense' })).rejects.toThrow(RangeError);
      await expect(terms.list({ limit: 101 })).rejects.toThrow(RangeError);
    });
  });

  it('keeps each kind in its own slug space and list', async () => {
    const s = store();
    expect((await s.tags.create({ id: 'x', slug: 'same', name: 'Tag' })).ok).toBe(true);
    expect((await s.categories.create(category('x'))).ok).toBe(true);
    expect((await s.categories.update('x', 1, { slug: 'same' })).ok).toBe(true);
    expect((await s.authors.create({ id: 'x', slug: 'same', name: 'Author' })).ok).toBe(true);
    expect((await s.tags.getBySlug('same'))?.item.name).toBe('Tag');
    expect((await s.authors.getBySlug('same'))?.item.name).toBe('Author');
    expect((await s.tags.list()).items.map((t) => t.item.name)).toEqual(['Tag']);

    await s.tags.create({ id: 'y', slug: 'y', name: 'Tag 2' });
    const cursor = (await s.tags.list({ limit: 1 })).cursor;
    expect(cursor).toBeDefined();
    await expect(s.authors.list({ cursor: cursor ?? '' })).rejects.toThrow(RangeError);
  });

  describe('category tree', () => {
    it('refuses a missing parent, on create and on update', async () => {
      const s = store();
      expect(await s.categories.create(category('a', 'ghost'))).toEqual({
        ok: false,
        error: 'parent_missing',
      });
      expect(await s.categories.get('a')).toBeUndefined();
      await s.categories.create(category('a'));
      expect(await s.categories.update('a', 1, { parentId: 'ghost' })).toEqual({
        ok: false,
        error: 'parent_missing',
      });
    });

    it('refuses a removed parent, and keeps a re-created category in step with its children entry', async () => {
      const s = store();
      await s.categories.create(category('gone'));
      expect((await s.categories.remove('gone', 1)).ok).toBe(true);
      expect(await s.categories.create(category('a', 'gone'))).toEqual({
        ok: false,
        error: 'parent_missing',
      });
      await s.categories.create(category('a'));
      expect(await s.categories.update('a', 1, { parentId: 'gone' })).toEqual({
        ok: false,
        error: 'parent_missing',
      });
      const again = await s.categories.create(category('gone'));
      expect(again.ok && again.value.rev).toBe(3);
      expect((await s.categories.children(undefined)).items).toEqual([
        { item: category('a'), rev: 1 },
        { item: category('gone'), rev: 3 },
      ]);
    });

    it('refuses a category as its own parent or under its own descendant', async () => {
      const s = store();
      expect(await s.categories.create(category('a', 'a'))).toEqual({
        ok: false,
        error: 'parent_cycle',
      });
      await chain(s, 3);
      expect(await s.categories.update('c1', 1, { parentId: 'c1' })).toEqual({
        ok: false,
        error: 'parent_cycle',
      });
      expect(await s.categories.update('c1', 1, { parentId: 'c3' })).toEqual({
        ok: false,
        error: 'parent_cycle',
      });
      expect((await s.categories.get('c1'))?.item.parentId).toBeUndefined();
    });

    it('refuses a category deeper than the limit, or a subtree moved too deep', async () => {
      const s = store();
      await chain(s, MAX_CATEGORY_DEPTH);
      const last = `c${String(MAX_CATEGORY_DEPTH)}`;
      expect(await s.categories.create(category('deep', last))).toEqual({
        ok: false,
        error: 'too_deep',
      });

      // x has a child, so it brings two levels: it fits one level higher than a leaf.
      await chain(s, 2, 'x');
      const fits = `c${String(MAX_CATEGORY_DEPTH - 2)}`;
      const tooLow = `c${String(MAX_CATEGORY_DEPTH - 1)}`;
      expect(await s.categories.update('x1', 1, { parentId: tooLow })).toEqual({
        ok: false,
        error: 'too_deep',
      });
      expect((await s.categories.update('x1', 1, { parentId: fits })).ok).toBe(true);
    });

    it('lists children by name, and the top level with no parent', async () => {
      const s = store();
      await s.categories.create(category('root'));
      await s.categories.create(category('b', 'root', 'banana'));
      await s.categories.create(category('a', 'root', 'Apple'));
      await s.categories.create(category('c', 'root', 'cherry'));
      expect(await childIds(s, undefined)).toEqual(['root']);

      const first = await s.categories.children('root', { limit: 2 });
      expect(first.items).toEqual([
        { item: category('a', 'root', 'Apple'), rev: 1 },
        { item: category('b', 'root', 'banana'), rev: 1 },
      ]);
      const second = await s.categories.children('root', { limit: 2, cursor: first.cursor });
      expect(second.items.map((c) => c.item.id)).toEqual(['c']);
      await expect(s.categories.children('a', { cursor: first.cursor ?? '' })).rejects.toThrow(
        RangeError
      );
      await expect(s.categories.children('root', { cursor: 'nonsense' })).rejects.toThrow(
        RangeError
      );
      expect(await childIds(s, 'a')).toEqual([]);
    });

    it('keeps children lists in step with renames, moves and removes', async () => {
      const s = store();
      await s.categories.create(category('p'));
      await s.categories.create(category('q'));
      await s.categories.create(category('k', 'p', 'kiwi'));
      await s.categories.create(category('l', 'p', 'lime'));

      await s.categories.update('l', 1, { name: 'avocado', description: 'green' });
      expect((await s.categories.children('p')).items).toEqual([
        { item: { ...category('l', 'p', 'avocado'), description: 'green' }, rev: 2 },
        { item: category('k', 'p', 'kiwi'), rev: 1 },
      ]);

      await s.categories.update('k', 1, { parentId: 'q' });
      expect(await childIds(s, 'p')).toEqual(['l']);
      expect(await childIds(s, 'q')).toEqual(['k']);

      await s.categories.update('k', 2, { parentId: undefined });
      expect(await childIds(s, 'q')).toEqual([]);
      expect(await childIds(s, undefined)).toEqual(['p', 'q', 'k']);

      await s.categories.remove('l', 2);
      expect(await childIds(s, 'p')).toEqual([]);
    });

    it('refuses to remove a category that has children', async () => {
      const s = store();
      await chain(s, 2);
      expect(await s.categories.remove('c1', 1)).toEqual({ ok: false, error: 'has_children' });
      expect(await s.categories.remove('c2', 1)).toEqual({ ok: true, value: null });
      expect(await s.categories.remove('c1', 1)).toEqual({ ok: true, value: null });
      expect(await childIds(s, undefined)).toEqual([]);
    });

    it('refuses racing moves that would together make a cycle', async () => {
      const prefix = `terms${String(++n)}`;
      const s = store(prefix);
      await s.categories.create(category('a'));
      await s.categories.create(category('b'));
      // Each move alone is fine; b under a lands while a under b is being written.
      const raced = racing(prefix, TransactWriteCommand, () =>
        s.categories.update('b', 1, { parentId: 'a' })
      );
      expect(await raced.categories.update('a', 1, { parentId: 'b' })).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await s.categories.get('a'))?.item.parentId).toBeUndefined();
      expect((await s.categories.get('b'))?.item.parentId).toBe('a');
    });

    it('refuses a move when a child added meanwhile would make the subtree too deep', async () => {
      const prefix = `terms${String(++n)}`;
      const s = store(prefix);
      await chain(s, MAX_CATEGORY_DEPTH - 1);
      await s.categories.create(category('x'));
      // x alone fits at the bottom; with a child it would not.
      const raced = racing(prefix, TransactWriteCommand, () =>
        s.categories.create(category('y', 'x'))
      );
      expect(
        await raced.categories.update('x', 1, { parentId: `c${String(MAX_CATEGORY_DEPTH - 1)}` })
      ).toEqual({ ok: false, error: 'conflict' });
      expect((await s.categories.get('x'))?.item.parentId).toBeUndefined();
    });

    it('refuses a child whose parent is removed meanwhile', async () => {
      const prefix = `terms${String(++n)}`;
      const s = store(prefix);
      await s.categories.create(category('p'));
      const raced = racing(prefix, TransactWriteCommand, () => s.categories.remove('p', 1));
      expect(await raced.categories.create(category('c', 'p'))).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect(await s.categories.get('c')).toBeUndefined();
      expect(await childIds(s, undefined)).toEqual([]);
    });

    it('reports a taken id as exists, before checking the parent', async () => {
      const s = store();
      await chain(s, 2);
      // c1 under its own child would be a cycle, but c1 is taken first.
      expect(await s.categories.create({ ...category('c1', 'c2'), slug: 'other' })).toEqual({
        ok: false,
        error: 'exists',
      });
    });

    it('refuses a move when a category below is renamed meanwhile', async () => {
      const prefix = `terms${String(++n)}`;
      const s = store(prefix);
      await chain(s, 2);
      await s.categories.create(category('x'));
      // The rename moves c2's child entry, which a concurrent children read could miss.
      const raced = racing(prefix, TransactWriteCommand, () =>
        s.categories.update('c2', 1, { name: 'Renamed' })
      );
      expect(await raced.categories.update('c1', 1, { parentId: 'x' })).toEqual({
        ok: false,
        error: 'conflict',
      });
      expect((await s.categories.get('c1'))?.item.parentId).toBeUndefined();
    });

    it('refuses a remove when a child is added meanwhile', async () => {
      const prefix = `terms${String(++n)}`;
      const s = store(prefix);
      await s.categories.create(category('p'));
      const raced = racing(prefix, TransactWriteCommand, () =>
        s.categories.create(category('c', 'p'))
      );
      expect(await raced.categories.remove('p', 1)).toEqual({ ok: false, error: 'conflict' });
      expect(await childIds(s, 'p')).toEqual(['c']);
    });
  });
});
