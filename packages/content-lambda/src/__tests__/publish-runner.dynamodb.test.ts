import type { Actor } from '@bates-solutions/content-core';
import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContentItem, createPublishRunner } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-16T12:00:00.000Z';
const SOON = '2026-12-16T12:30:00.000Z';
const LATER = '2026-12-16T18:00:00.000Z';
const T1 = '2026-12-16T13:00:00.000Z';
const editor: Actor = { authorId: 'au-1', role: 'editor' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

describe.skipIf(endpoint === undefined)('publish runner (DynamoDB Local)', () => {
  let local: LocalStore;
  let store: ContentStore;

  beforeAll(async () => {
    local = await createLocalStore();
    store = local.store;
  });

  afterAll(async () => {
    await local.drop();
  });

  async function scheduleArticle(id: string, at: string): Promise<void> {
    const created = await store.articles.create(
      {
        id,
        slug: id,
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
    const scheduled = await store.articles.act(
      id,
      created.value.rev,
      { type: 'schedule', at },
      editor,
      T0
    );
    if (!scheduled.ok) throw new Error(scheduled.error);
  }

  async function schedulePage(id: string, at: string): Promise<void> {
    const created = await store.pages.create(
      { id, slug: id, title: id, body, ownerId: 'au-1' },
      T0
    );
    if (!created.ok) throw new Error(created.error);
    const scheduled = await store.pages.act(
      id,
      created.value.rev,
      { type: 'schedule', at },
      editor,
      T0
    );
    if (!scheduled.ok) throw new Error(scheduled.error);
  }

  it('publishes the articles and pages that are due, and only those', async () => {
    await scheduleArticle('due', SOON);
    await scheduleArticle('later', LATER);
    await schedulePage('about', SOON);
    const announced: string[] = [];

    const result = await createPublishRunner({
      store,
      clock: () => T1,
      events: {
        published: ({ kind, item }: ContentItem) => {
          announced.push(`${kind}:${item.id}:${item.status}`);
          return Promise.resolve();
        },
      },
    })();

    expect(result).toEqual({
      now: T1,
      published: { articles: ['due'], pages: ['about'] },
      failed: [],
    });
    expect(announced.sort()).toEqual(['article:due:published', 'page:about:published']);
    expect((await store.articles.get('due'))?.item).toMatchObject({
      status: 'published',
      publishedAt: SOON,
    });
    expect((await store.articles.get('later'))?.item.status).toBe('scheduled');
  });
});
