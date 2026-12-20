import type { Actor } from '@bates-solutions/content-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type AdminApi, createAdminApi } from '../index.js';
import { type LocalStore, createLocalStore, endpoint } from './local-table.js';

const T0 = '2026-12-20T12:00:00.000Z';
const LINK = 'https://news.example.com/story';
const editor: Actor = { authorId: 'au-1', role: 'editor' };

function newArticle(id: string, externalUrl?: string) {
  return {
    id,
    slug: id,
    title: id,
    body: { type: 'doc', content: [] },
    authorIds: ['au-1'],
    categoryIds: [],
    tagIds: [],
    ...(externalUrl === undefined ? {} : { externalUrl }),
  };
}

interface Reply {
  status: number;
  rev: number;
  item: { externalUrl?: string };
  error?: string;
  issues?: { path: PropertyKey[]; message: string }[];
}

function caller(api: AdminApi) {
  return async (method: string, path: string, payload?: unknown): Promise<Reply> => {
    const response = await api.handle({
      method,
      path,
      query: {},
      headers: {},
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const parsed = (response.body === undefined ? {} : JSON.parse(response.body)) as Omit<
      Reply,
      'status'
    >;
    return { status: response.status, ...parsed };
  };
}

describe.skipIf(endpoint === undefined)(
  'link articles through the admin API (DynamoDB Local)',
  () => {
    let local: LocalStore;
    let call: ReturnType<typeof caller>;

    beforeAll(async () => {
      local = await createLocalStore();
      call = caller(createAdminApi({ store: local.store, actor: () => editor, clock: () => T0 }));
    });

    afterAll(async () => {
      await local.drop();
    });

    it('creates a link article, and refuses an http link with its path', async () => {
      expect(await call('POST', '/articles', newArticle('a1', LINK))).toMatchObject({
        status: 201,
        item: { externalUrl: LINK },
      });
      const refused = await call(
        'POST',
        '/articles',
        newArticle('a2', 'http://news.example.com/x')
      );
      expect(refused).toMatchObject({ status: 422, error: 'invalid' });
      expect(refused.issues?.map(({ path }) => path)).toEqual([['externalUrl']]);
    });

    it('sets a link on PATCH and clears it with null', async () => {
      const created = await call('POST', '/articles', newArticle('a3'));
      const set = await call('PATCH', '/articles/a3', { rev: created.rev, externalUrl: LINK });
      expect(set).toMatchObject({ status: 200, item: { externalUrl: LINK } });
      const cleared = await call('PATCH', '/articles/a3', { rev: set.rev, externalUrl: null });
      expect(cleared.status).toBe(200);
      expect(cleared.item).not.toHaveProperty('externalUrl');
    });
  }
);
