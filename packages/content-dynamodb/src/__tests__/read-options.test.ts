import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore } from '../index.js';
import { createContentStore } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-17T12:00:00.000Z';
const editor: Actor = { authorId: 'au-1', role: 'editor' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

/** A store on a fresh prefix whose client records the ConsistentRead of every GetCommand. */
function recordingStore(): { store: ContentStore; reads: (boolean | undefined)[] } {
  n += 1;
  const real = documentClient();
  const reads: (boolean | undefined)[] = [];
  const client = {
    send: (command: unknown) => {
      if (command instanceof GetCommand) reads.push(command.input.ConsistentRead);
      return real.send(command as GetCommand);
    },
  } as unknown as DynamoDBDocumentClient;
  const store = createContentStore({ client, tableName, prefix: `reads${String(n)}` });
  return { store, reads };
}

async function publishedArticle(store: ContentStore, id: string, slug: string): Promise<void> {
  if ((await store.authors.get('au-1')) === undefined) {
    await store.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  }
  const created = await store.articles.create(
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
  );
  if (!created.ok) throw new Error(created.error);
  const done = await store.articles.act(id, created.value.rev, { type: 'publish' }, editor, T0);
  if (!done.ok) throw new Error(done.error);
}

async function publishedPage(
  store: ContentStore,
  id: string,
  slug: string,
  parentId?: string
): Promise<void> {
  const created = await store.pages.create(
    { id, slug, title: id, body, ownerId: 'au-1', ...(parentId === undefined ? {} : { parentId }) },
    T0
  );
  if (!created.ok) throw new Error(created.error);
  const done = await store.pages.act(id, created.value.rev, { type: 'publish' }, editor, T0);
  if (!done.ok) throw new Error(done.error);
}

describe.skipIf(endpoint === undefined)('read options (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  it('reads a redirect strongly consistent by default and eventually consistent when asked', async () => {
    const { store, reads } = recordingStore();
    const put = await store.redirects.put({ from: '/old', to: '/new' }, T0);
    expect(put.ok).toBe(true);

    reads.length = 0;
    const strong = await store.redirects.get('/old');
    expect(reads).toEqual([true]);

    reads.length = 0;
    const eventual = await store.redirects.get('/old', { consistent: false });
    expect(reads).toEqual([false]);
    expect(eventual).toEqual(strong);
    expect(eventual?.item.to).toBe('/new');

    reads.length = 0;
    expect(await store.redirects.get('/old', { consistent: true })).toEqual(strong);
    expect(reads).toEqual([true]);
  });

  it('resolves a moved article slug with eventually consistent reads only', async () => {
    const { store, reads } = recordingStore();
    await publishedArticle(store, 'a1', 'first');
    const rev = (await store.articles.get('a1'))?.rev ?? 0;
    expect((await store.articles.update('a1', rev, { slug: 'second' }, T0)).ok).toBe(true);

    reads.length = 0;
    const moved = await store.articles.resolveSlug('first', { consistent: false });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read === false)).toBe(true);
    expect(moved?.moved).toBe(true);
    expect(moved?.item.slug).toBe('second');
    expect(moved).toEqual(await store.articles.resolveSlug('first'));

    reads.length = 0;
    await store.articles.resolveSlug('second');
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read === true)).toBe(true);
  });

  it('resolves a nested page slug with eventually consistent reads only', async () => {
    const { store, reads } = recordingStore();
    await publishedPage(store, 'p1', 'about');
    await publishedPage(store, 'p2', 'team', 'p1');
    const rev = (await store.pages.get('p2'))?.rev ?? 0;
    expect((await store.pages.update('p2', rev, { slug: 'people' }, T0)).ok).toBe(true);

    reads.length = 0;
    const moved = await store.pages.resolveSlug('team', 'p1', { consistent: false });
    expect(reads.every((read) => read === false)).toBe(true);
    expect(moved?.moved).toBe(true);
    expect(moved?.item.slug).toBe('people');

    reads.length = 0;
    const current = await store.pages.resolveSlug('people', 'p1', { consistent: false });
    expect(reads.every((read) => read === false)).toBe(true);
    expect(current?.moved).toBe(false);
  });

  it('answers nothing when an eventual read pairs a retired claim with the item from before', async () => {
    n += 1;
    const real = documentClient();
    // Eventually consistent item reads answer as recorded before the rename; claims read fresh.
    const before = new Map<string, unknown>();
    let replay = false;
    const client = {
      send: async (command: unknown) => {
        const out = (await real.send(command as GetCommand)) as { Item?: Record<string, unknown> };
        if (command instanceof GetCommand && command.input.ConsistentRead === false) {
          const key = JSON.stringify(command.input.Key);
          if (!replay && out.Item !== undefined && out.Item['kind'] !== 'slug')
            before.set(key, out);
          if (replay && before.has(key)) return before.get(key);
        }
        return out;
      },
    } as unknown as DynamoDBDocumentClient;
    const store = createContentStore({ client, tableName, prefix: `reads${String(n)}` });
    await publishedArticle(store, 'a1', 'first');
    expect((await store.articles.resolveSlug('first', { consistent: false }))?.moved).toBe(false);
    const rev = (await store.articles.get('a1'))?.rev ?? 0;
    expect((await store.articles.update('a1', rev, { slug: 'second' }, T0)).ok).toBe(true);

    replay = true;
    expect(await store.articles.resolveSlug('first', { consistent: false })).toBeUndefined();
    replay = false;
    expect((await store.articles.resolveSlug('first', { consistent: false }))?.item.slug).toBe(
      'second'
    );
  });

  it('gets an item by id eventually consistent when asked', async () => {
    const { store, reads } = recordingStore();
    await publishedPage(store, 'p1', 'home');

    reads.length = 0;
    const strong = await store.pages.get('p1');
    expect(reads).toEqual([true]);

    reads.length = 0;
    const eventual = await store.pages.get('p1', { consistent: false });
    expect(reads).toEqual([false]);
    expect(eventual).toEqual(strong);
  });
});
