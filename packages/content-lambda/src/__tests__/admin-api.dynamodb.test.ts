import type { Actor } from '@bates-solutions/content-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminApi, type ContentItem, createAdminApi } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-16T12:00:00.000Z';
const LATER = '2026-12-17T12:00:00.000Z';
const body = { type: 'doc', content: [{ type: 'paragraph', content: [] }] };
const actors: Record<string, Actor> = {
  co: { authorId: 'au-1', role: 'contributor' },
  ed: { authorId: 'ed-1', role: 'editor' },
};

describe.skipIf(endpoint === undefined)('admin API (DynamoDB Local)', () => {
  let local: LocalStore;
  let api: AdminApi;
  const events: string[] = [];

  beforeAll(async () => {
    local = await createLocalStore();
    const record =
      (name: string) =>
      ({ kind, item }: ContentItem) => {
        events.push(`${name} ${kind}:${item.id}:${item.status}`);
        return Promise.resolve();
      };
    api = createAdminApi({
      store: local.store,
      actor: (request) => actors[request.headers['x-actor'] ?? ''],
      events: { published: record('published'), unpublished: record('unpublished') },
      clock: () => T0,
    });
  });

  afterAll(async () => {
    await local.drop();
  });

  async function call(who: string, method: string, path: string, payload?: unknown, query = {}) {
    const response = await api.handle({
      method,
      path,
      query,
      headers: { 'x-actor': who },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const parsed = (response.body === undefined ? {} : JSON.parse(response.body)) as {
      rev: number;
      item: { status: string };
      error?: string;
    };
    return { status: response.status, ...parsed };
  }

  it('takes an article from a contributor draft through review, schedule, publish and unpublish', async () => {
    const created = await call('co', 'POST', '/articles', {
      id: 'post',
      slug: 'post',
      title: 'Post',
      body,
      authorIds: ['au-1'],
      categoryIds: [],
      tagIds: [],
    });
    expect(created).toMatchObject({ status: 201, item: { status: 'draft', ownerId: 'au-1' } });

    const submitted = await call('co', 'POST', '/articles/post/actions', {
      rev: created.rev,
      action: { type: 'submit' },
    });
    expect(submitted.item.status).toBe('in_review');

    const forbidden = await call('co', 'POST', '/articles/post/actions', {
      rev: submitted.rev,
      action: { type: 'publish' },
    });
    expect(forbidden).toMatchObject({ status: 403, error: 'forbidden' });

    const scheduled = await call('ed', 'POST', '/articles/post/actions', {
      rev: submitted.rev,
      action: { type: 'schedule', at: LATER },
    });
    expect(scheduled.item.status).toBe('scheduled');

    const stale = await call('ed', 'POST', '/articles/post/actions', {
      rev: submitted.rev,
      action: { type: 'publish' },
    });
    expect(stale).toMatchObject({ status: 409, error: 'conflict' });

    const published = await call('ed', 'POST', '/articles/post/actions', {
      rev: scheduled.rev,
      action: { type: 'publish' },
    });
    expect(published).toMatchObject({
      status: 200,
      item: { status: 'published', publishedAt: T0 },
    });

    const live = await call('ed', 'DELETE', '/articles/post', undefined, {
      rev: String(published.rev),
    });
    expect(live).toMatchObject({ status: 409, error: 'live' });

    const unpublished = await call('ed', 'POST', '/articles/post/actions', {
      rev: published.rev,
      action: { type: 'unpublish' },
    });
    expect(unpublished.item.status).toBe('draft');

    const removed = await call('ed', 'DELETE', '/articles/post', undefined, {
      rev: String(unpublished.rev),
    });
    expect(removed.status).toBe(204);
    expect(await local.store.articles.get('post')).toBeUndefined();
    expect(events).toEqual(['published article:post:published', 'unpublished article:post:draft']);
  });

  it('pages a list of several statuses and an author list with their cursors', async () => {
    for (const [i, id] of ['l1', 'l2', 'l3'].entries()) {
      const created = await call('ed', 'POST', '/articles', {
        id,
        slug: id,
        title: id,
        body,
        authorIds: ['au-1'],
        categoryIds: [],
        tagIds: [],
      });
      if (i === 1) {
        await call('ed', 'POST', `/articles/${id}/actions`, {
          rev: created.rev,
          action: { type: 'submit' },
        });
      }
    }
    async function every(query: Record<string, string>): Promise<string[]> {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const response = await api.handle({
          method: 'GET',
          path: '/articles',
          query: { ...query, limit: '1', ...(cursor === undefined ? {} : { cursor }) },
          headers: { 'x-actor': 'ed' },
          body: undefined,
        });
        expect(response.status).toBe(200);
        const page = JSON.parse(response.body ?? '{}') as {
          items: { item: { id: string } }[];
          cursor?: string;
        };
        seen.push(...page.items.map((entry) => entry.item.id));
        cursor = page.cursor;
      } while (cursor !== undefined && seen.length < 10);
      return seen;
    }
    expect((await every({ status: 'draft,in_review' })).filter((id) => id.startsWith('l'))).toEqual(
      ['l3', 'l2', 'l1']
    );
    expect(await every({ author: 'au-1', status: 'draft' })).toEqual(['l3', 'l1']);
  });

  it('refuses a stale rev on update, and a term that does not exist', async () => {
    const created = await call('ed', 'POST', '/pages', {
      id: 'about',
      slug: 'about',
      title: 'About',
      body,
    });
    const first = await call('ed', 'PATCH', '/pages/about', {
      rev: created.rev,
      title: 'About us',
    });
    expect(first.status).toBe(200);
    const second = await call('ed', 'PATCH', '/pages/about', { rev: created.rev, title: 'Lost' });
    expect(second).toMatchObject({ status: 409, error: 'conflict' });
    expect((await local.store.pages.get('about'))?.item.title).toBe('About us');

    const missing = await call('ed', 'POST', '/articles', {
      id: 'tagged',
      slug: 'tagged',
      title: 'Tagged',
      body,
      authorIds: ['au-1'],
      categoryIds: [],
      tagIds: ['nope'],
    });
    expect(missing).toMatchObject({ status: 422, error: 'term_missing' });
  });

  it('lists, reads and restores a page version through the store', async () => {
    const created = await call('ed', 'POST', '/pages', {
      id: 'team',
      slug: 'team',
      title: 'Team',
      body,
    });
    const edited = await call('ed', 'PATCH', '/pages/team', {
      rev: created.rev,
      title: 'Our team',
    });
    const listed = await call('co', 'GET', '/pages/team/history');
    expect(listed).toMatchObject({ status: 200, items: [{ rev: created.rev, title: 'Team' }] });
    const version = await call('co', 'GET', `/pages/team/history/${String(created.rev)}`);
    expect(version).toMatchObject({ status: 200, rev: created.rev, item: { title: 'Team' } });

    const restored = await call(
      'ed',
      'POST',
      `/pages/team/history/${String(created.rev)}/restore`,
      {
        rev: edited.rev,
      }
    );
    expect(restored).toMatchObject({ status: 200, rev: edited.rev + 1, item: { title: 'Team' } });
    const after = await call('ed', 'GET', '/pages/team/history');
    expect(after).toMatchObject({
      items: [
        { rev: edited.rev, title: 'Our team' },
        { rev: created.rev, title: 'Team' },
      ],
    });
  });

  it('saves a working copy of a page and applies it through the store', async () => {
    const created = await call('ed', 'POST', '/pages', {
      id: 'contact',
      slug: 'contact',
      title: 'Contact',
      body,
    });
    const saved = await call('ed', 'PUT', '/pages/contact/working', {
      rev: created.rev,
      title: 'Contact us',
    });
    expect(saved).toMatchObject({ status: 200, baseRev: created.rev, savedBy: 'ed-1' });
    expect((await local.store.pages.get('contact'))?.item.title).toBe('Contact');

    const applied = await call('ed', 'POST', '/pages/contact/working/apply', { rev: created.rev });
    expect(applied).toMatchObject({
      status: 200,
      rev: created.rev + 1,
      item: { title: 'Contact us' },
    });
    expect((await call('ed', 'GET', '/pages/contact/working')).status).toBe(404);
    expect(await call('ed', 'GET', '/pages/contact/history')).toMatchObject({
      items: [{ rev: created.rev, title: 'Contact' }],
    });
  });
});
