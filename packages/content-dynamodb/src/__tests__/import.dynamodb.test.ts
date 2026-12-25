import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Article, Page } from '@bates-solutions/content-core';
import type { ContentStore } from '../index.js';
import { createContentStore, importItems } from '../index.js';
import { createTable, documentClient, endpoint } from './table.js';

const CREATED = '2025-03-01T09:00:00.000Z';
const PUBLISHED = '2025-03-02T10:00:00.000Z';
const EDITED = '2025-06-01T08:00:00.000Z';
const NOW = '2026-12-24T12:00:00.000Z';
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

/** A post published in 2025, as an import brings it in. */
function post(id: string, extra: Partial<Article> = {}): Article {
  return {
    id,
    slug: id,
    title: `Title ${id}`,
    body,
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: ['t1'],
    ownerId: 'au-1',
    status: 'published',
    createdAt: CREATED,
    updatedAt: EDITED,
    publishedAt: PUBLISHED,
    ...extra,
  };
}

function page(id: string, extra: Partial<Page> = {}): Page {
  return {
    id,
    slug: id,
    title: `Page ${id}`,
    body,
    ownerId: 'au-1',
    status: 'published',
    createdAt: CREATED,
    updatedAt: EDITED,
    publishedAt: PUBLISHED,
    ...extra,
  };
}

describe.skipIf(endpoint === undefined)('importing (DynamoDB Local)', () => {
  let tableName = '';
  let drop: () => Promise<void> = () => Promise.resolve();
  let n = 0;

  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });

  afterAll(async () => {
    await drop();
  });

  /** A store on a fresh prefix holding author au-1 and tag t1. */
  async function store(): Promise<ContentStore> {
    const s = createContentStore({
      client: documentClient(),
      tableName,
      prefix: `imp${String(++n)}`,
    });
    await s.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
    await s.tags.create({ id: 't1', slug: 't1', name: 'Tag' });
    return s;
  }

  it('keeps a published post as given: its dates, its slug and its place in lists', async () => {
    const s = await store();
    const imported = await s.articles.importItem(post('a1'), NOW);
    expect(imported).toStrictEqual({ ok: true, value: { item: post('a1'), rev: 1 } });

    expect(await s.articles.get('a1')).toStrictEqual({ item: post('a1'), rev: 1 });
    expect(await s.articles.getBySlug('a1')).toMatchObject({ item: { id: 'a1' } });
    const listed = await s.articles.list('published');
    expect(listed.items.map((i) => i.item.id)).toStrictEqual(['a1']);
    const byTag = await s.articles.listByTerm('tag', 't1');
    expect(byTag.items.map((i) => i.item.publishedAt)).toStrictEqual([PUBLISHED]);
  });

  it('lists imported posts by their own publish dates, not the import date', async () => {
    const s = await store();
    await s.articles.importItem(post('older', { publishedAt: '2024-01-01T00:00:00.000Z' }), NOW);
    await s.articles.importItem(post('newer'), NOW);
    const listed = await s.articles.list('published');
    expect(listed.items.map((i) => i.item.id)).toStrictEqual(['newer', 'older']);
  });

  it('stores times given in another offset in UTC', async () => {
    const s = await store();
    const result = await s.articles.importItem(
      post('tz', {
        publishedAt: '2025-03-02T12:00:00+02:00',
        createdAt: '2025-03-01T01:00:00-08:00',
      }),
      NOW
    );
    expect(result).toMatchObject({
      ok: true,
      value: { item: { publishedAt: PUBLISHED, createdAt: CREATED } },
    });
    expect(await s.articles.get('tz')).toMatchObject({
      item: { publishedAt: PUBLISHED, createdAt: CREATED },
    });
  });

  it('imports a draft and an archived post, which then go through the workflow as usual', async () => {
    const s = await store();
    const draft = post('d1', { status: 'draft' });
    Reflect.deleteProperty(draft, 'publishedAt');
    expect(await s.articles.importItem(draft, NOW)).toMatchObject({ ok: true });
    expect(await s.articles.importItem(post('ar1', { status: 'archived' }), NOW)).toMatchObject({
      ok: true,
    });
    const published = await s.articles.act(
      'd1',
      1,
      { type: 'publish' },
      { authorId: 'au-1', role: 'author' },
      NOW
    );
    expect(published).toMatchObject({ ok: true, value: { item: { publishedAt: NOW }, rev: 2 } });
  });

  it('leaves a scheduled post whose time has passed for publishDue, dated at its time', async () => {
    const s = await store();
    const due = post('s1', { status: 'scheduled', scheduledFor: PUBLISHED });
    Reflect.deleteProperty(due, 'publishedAt');
    expect(await s.articles.importItem(due, NOW)).toMatchObject({ ok: true });
    expect(await s.articles.publishDue(NOW)).toStrictEqual({ published: ['s1'], failed: [] });
    expect(await s.articles.get('s1')).toMatchObject({
      item: { status: 'published', publishedAt: PUBLISHED },
    });
  });

  it('never overwrites: an id already there is `exists`', async () => {
    const s = await store();
    await s.articles.importItem(post('a1'), NOW);
    expect(await s.articles.importItem(post('a1', { title: 'Changed' }), NOW)).toStrictEqual({
      ok: false,
      error: 'exists',
    });
    expect(await s.articles.get('a1')).toMatchObject({ item: { title: 'Title a1' }, rev: 1 });
  });

  it('never brings back an item removed since an earlier run', async () => {
    const s = await store();
    await s.articles.importItem(post('rm'), NOW);
    expect(await s.articles.remove('rm', 1)).toMatchObject({ ok: true });
    expect(await importItems(s.articles, [post('rm')], NOW)).toMatchObject([
      { id: 'rm', result: 'skipped' },
    ]);
    expect(await s.articles.get('rm')).toBeUndefined();
    expect(await s.articles.getBySlug('rm')).toBeUndefined();
  });

  it('refuses a publishedAt after now: a post still to come is imported as scheduled', async () => {
    const s = await store();
    const future = '2027-01-01T00:00:00.000Z';
    expect(await s.articles.importItem(post('f1', { publishedAt: future }), NOW)).toStrictEqual({
      ok: false,
      error: 'invalid',
      issues: [
        {
          path: ['publishedAt'],
          message: "publishedAt can't be after now: import an item still to come as scheduled",
        },
      ],
    });
    expect(await s.articles.get('f1')).toBeUndefined();
    await expect(s.articles.importItem(post('f2'), 'today')).rejects.toThrow(RangeError);

    const edited = await s.articles.importItem(
      post('f3', { createdAt: future, updatedAt: future }),
      NOW
    );
    expect(edited).toStrictEqual({
      ok: false,
      error: 'invalid',
      issues: [
        { path: ['createdAt'], message: "createdAt can't be after now" },
        { path: ['updatedAt'], message: "updatedAt can't be after now" },
      ],
    });
    expect(await s.articles.get('f3')).toBeUndefined();
  });

  it('refuses a taken slug, a missing term and a state the workflow could not reach', async () => {
    const s = await store();
    await s.articles.importItem(post('a1'), NOW);
    expect(await s.articles.importItem(post('a2', { slug: 'a1' }), NOW)).toStrictEqual({
      ok: false,
      error: 'slug_taken',
    });
    expect(await s.articles.importItem(post('a3', { tagIds: ['nope'] }), NOW)).toStrictEqual({
      ok: false,
      error: 'term_missing',
      missing: [{ kind: 'tag', id: 'nope' }],
    });
    const unpublished = post('a4');
    Reflect.deleteProperty(unpublished, 'publishedAt');
    expect(await s.articles.importItem(unpublished, NOW)).toStrictEqual({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['publishedAt'], message: 'A published item needs publishedAt' }],
    });
    expect(await s.articles.importItem(post('a5', { createdAt: 'yesterday' }), NOW)).toMatchObject({
      ok: false,
      error: 'invalid',
      issues: [{ path: ['createdAt'] }],
    });
    // Nothing was written for any of them, so their ids and slugs are free.
    for (const id of ['a2', 'a3', 'a4', 'a5']) expect(await s.articles.get(id)).toBeUndefined();
    expect(await s.articles.importItem(post('a3'), NOW)).toMatchObject({ ok: true });
  });

  it('imports pages under their parents', async () => {
    const s = await store();
    expect(await s.pages.importItem(page('about'), NOW)).toMatchObject({ ok: true });
    expect(await s.pages.importItem(page('team', { parentId: 'about' }), NOW)).toMatchObject({
      ok: true,
    });
    expect(await s.pages.getBySlug('team', 'about')).toMatchObject({
      item: { id: 'team', publishedAt: PUBLISHED, createdAt: CREATED },
    });
    expect(await s.pages.getBySlug('team')).toBeUndefined();
  });

  it('importItems reports each post, and a re-run skips the ones that landed', async () => {
    const s = await store();
    const posts = [post('p1'), post('p2', { tagIds: ['nope'] }), post('p3')];
    const first = await importItems(s.articles, posts, NOW);
    expect(first.map((o) => o.result)).toStrictEqual(['created', 'failed', 'created']);

    const fixed = [post('p1'), post('p2'), post('p3')];
    const again = await importItems(s.articles, fixed, NOW);
    expect(again.map((o) => o.result)).toStrictEqual(['skipped', 'created', 'skipped']);
    const listed = await s.articles.list('published');
    expect(listed.items.map((i) => i.item.id).sort()).toStrictEqual(['p1', 'p2', 'p3']);
  });
});
