import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Actor } from '@bates-solutions/content-core';
import {
  type ContentStore,
  DEFAULT_KEY_NAMES,
  createContentStore,
} from '@bates-solutions/content-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContentItem, createPublishRunner } from '../index.js';

// DynamoDB Local, as in content-dynamodb: set DYNAMODB_ENDPOINT to run these.
// CI runs the service and must not skip them.
const endpoint = process.env['DYNAMODB_ENDPOINT'];
if (endpoint === undefined && process.env['CI'] !== undefined) {
  throw new Error('DYNAMODB_ENDPOINT is not set: CI must run the DynamoDB integration tests');
}

const T0 = '2026-12-16T12:00:00.000Z';
const SOON = '2026-12-16T12:30:00.000Z';
const LATER = '2026-12-16T18:00:00.000Z';
const T1 = '2026-12-16T13:00:00.000Z';
const editor: Actor = { authorId: 'au-1', role: 'editor' };
const body = { type: 'doc' as const, content: [{ type: 'paragraph', content: [] }] };

describe.skipIf(endpoint === undefined)('publish runner (DynamoDB Local)', () => {
  const names = DEFAULT_KEY_NAMES;
  const tableName = `content-lambda-test-${crypto.randomUUID()}`;
  let raw: DynamoDBClient;
  let store: ContentStore;

  beforeAll(async () => {
    raw = new DynamoDBClient({
      ...(endpoint === undefined ? {} : { endpoint }),
      region: 'local',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    await raw.send(
      new CreateTableCommand({
        TableName: tableName,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [names.pk, names.sk, names.gsi1pk, names.gsi1sk].map((name) => ({
          AttributeName: name,
          AttributeType: 'S',
        })),
        KeySchema: [
          { AttributeName: names.pk, KeyType: 'HASH' },
          { AttributeName: names.sk, KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: names.gsi1,
            KeySchema: [
              { AttributeName: names.gsi1pk, KeyType: 'HASH' },
              { AttributeName: names.gsi1sk, KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      })
    );
    store = createContentStore({
      client: DynamoDBDocumentClient.from(raw),
      tableName,
      prefix: 'site',
    });
    await store.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  });

  afterAll(async () => {
    await raw.send(new DeleteTableCommand({ TableName: tableName }));
    raw.destroy();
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
