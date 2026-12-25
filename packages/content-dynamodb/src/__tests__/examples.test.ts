// The README's recipes, run as written against DynamoDB Local, so the docs
// can't drift from the code.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore, NewArticle } from '../index.js';
import { createContentStore, importItems } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

const editor: Actor = { authorId: 'a1', role: 'editor' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

function post(id: string, slug: string, terms: Partial<NewArticle> = {}): NewArticle {
  return {
    id,
    slug,
    title: id,
    body,
    authorIds: ['a1'],
    categoryIds: [],
    tagIds: [],
    ownerId: 'a1',
    ...terms,
  };
}

describe.skipIf(endpoint === undefined)('README examples', () => {
  let tableName = '';
  let drop: () => Promise<void> = () => Promise.resolve();
  let n = 0;
  const store = (): ContentStore =>
    createContentStore({
      client: documentClient(),
      tableName,
      prefix: `ex${String(++n)}`,
      siteOrigins: ['https://example.com', 'https://www.example.com'],
    });

  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  it('taxonomy: terms, references, archives and removal', async () => {
    const { articles, categories, tags, authors } = store();
    const now = '2026-12-01T10:00:00.000Z';

    expect((await authors.create({ id: 'a1', slug: 'sam', name: 'Sam' })).ok).toBe(true);
    expect((await categories.create({ id: 'c1', slug: 'recipes', name: 'Recipes' })).ok).toBe(true);
    const sub = await categories.create({
      id: 'c2',
      slug: 'preserves',
      name: 'Preserves',
      parentId: 'c1',
    });
    expect(sub.ok).toBe(true);
    const orphan = await categories.create({ id: 'c3', slug: 'x', name: 'X', parentId: 'nope' });
    expect(orphan).toEqual({ ok: false, error: 'parent_missing' });
    expect((await tags.create({ id: 't1', slug: 'quick', name: 'Quick' })).ok).toBe(true);

    const missing = await articles.create(post('p0', 'p0', { tagIds: ['t9'] }), now);
    expect(missing).toEqual({
      ok: false,
      error: 'term_missing',
      missing: [{ kind: 'tag', id: 't9' }],
    });

    const created = await articles.create(
      post('p1', 'brine', { categoryIds: ['c2'], tagIds: ['t1'] }),
      now
    );
    if (!created.ok) throw new Error(created.error);
    await articles.act('p1', created.value.rev, { type: 'publish' }, editor, now);

    const archive = await articles.listByTerm('category', 'c2', { limit: 10 });
    expect(archive.items.map((s) => s.item.id)).toEqual(['p1']);
    const kids = await categories.children('c1');
    expect(kids.items.map((s) => s.item.id)).toEqual(['c2']);

    const tag = await tags.get('t1');
    expect(await tags.remove('t1', tag?.rev ?? 0)).toEqual({ ok: false, error: 'in_use' });
    const parent = await categories.get('c1');
    expect(await categories.remove('c1', parent?.rev ?? 0)).toEqual({
      ok: false,
      error: 'has_children',
    });
  });

  it('redirects: put, results, list and remove', async () => {
    const { redirects } = store();
    const now = '2026-12-01T10:00:00.000Z';

    const added = await redirects.put({ from: '/old-post', to: '/blog/new-post' }, now);
    expect(added.ok && added.value.remaining).toBe(false);
    expect(await redirects.put({ from: '/a', to: '/a' }, now)).toEqual({
      ok: false,
      error: 'self',
    });
    await redirects.put({ from: '/b', to: '/c' }, now);
    expect(await redirects.put({ from: '/c', to: '/b' }, now)).toEqual({
      ok: false,
      error: 'loop',
    });

    // An own-origin URL is stored as its path.
    const own = await redirects.put(
      { from: '/x', to: 'https://www.example.com/blog/new-post#top' },
      now
    );
    expect(own.ok && own.value.item.to).toBe('/blog/new-post');

    // Collapsing: /blog/new-post moves on, and /old-post and /x follow it.
    await redirects.put({ from: '/blog/new-post', to: '/blog/newer-post' }, now);
    expect((await redirects.get('/old-post'))?.item.to).toBe('/blog/newer-post');

    const froms: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await redirects.list({ limit: 2, cursor });
      froms.push(...page.items.map((s) => s.item.from));
      cursor = page.cursor;
    } while (cursor !== undefined);
    expect(froms).toEqual(['/b', '/blog/new-post', '/old-post', '/x']);

    const found = await redirects.get('/old-post');
    expect(await redirects.remove('/old-post', found?.rev ?? 0)).toEqual({ ok: true, value: null });
    expect(await redirects.get('/old-post')).toBeUndefined();
  });

  it('import: original dates and old slugs', async () => {
    const { articles, authors, redirects } = store();
    await authors.create({ id: 'a1', slug: 'sam', name: 'Sam' });
    const published = '2025-05-01T09:00:00.000Z';
    const edited = '2025-06-01T09:00:00.000Z';
    const now = '2026-12-01T10:00:00.000Z';

    // Imported as it stood, with its oldest slug, then moved to each later slug.
    const imported = { ...post('p1', 'events'), status: 'published' as const };
    const dated = {
      ...imported,
      createdAt: published,
      updatedAt: published,
      publishedAt: published,
    };
    const [outcome] = await importItems(articles, [dated], now);
    if (outcome?.result !== 'created') throw new Error(outcome?.result);
    const r = await articles.update(
      'p1',
      outcome.value.rev,
      { slug: 'summer-events-2025' },
      edited
    );
    if (!r.ok) throw new Error(r.error);

    expect(r.value.item.publishedAt).toBe(published);
    expect(r.value.item.createdAt).toBe(published);
    expect(r.value.item.updatedAt).toBe(edited);
    const page = await articles.list('published');
    expect(page.items.map((s) => s.item.id)).toEqual(['p1']);
    const old = await articles.resolveSlug('events');
    expect(old?.moved).toBe(true);
    expect(old?.item.slug).toBe('summer-events-2025');
    expect((await articles.resolveSlug('summer-events-2025'))?.moved).toBe(false);

    // Other old URLs become path redirects to the current URL.
    const link = { from: '/?p=123', to: '/blog/summer-events-2025' };
    const first = await redirects.put(link, now);
    expect(first.ok && first.value.item).toMatchObject({ ...link, status: 301 });

    // Running the import again skips the item, and stores the redirect unchanged.
    expect(await importItems(articles, [dated], now)).toMatchObject([
      { id: 'p1', result: 'skipped' },
    ]);
    const again = await redirects.put(link, now);
    expect(again.ok && again.value.item).toMatchObject({ ...link, status: 301 });

    // A put that isn't a path is invalid.
    const bad = await redirects.put({ from: 'not a path', to: '/x' }, now);
    expect(!bad.ok && bad.error).toBe('invalid');
  });
});
