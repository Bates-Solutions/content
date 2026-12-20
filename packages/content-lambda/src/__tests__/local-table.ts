import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Fields } from '@bates-solutions/content-core';
import {
  type ContentStore,
  DEFAULT_KEY_NAMES,
  type FieldsSchemas,
  createContentStore,
} from '@bates-solutions/content-dynamodb';

// DynamoDB Local, as in content-dynamodb: set DYNAMODB_ENDPOINT to run the integration tests.
// CI runs the service and must not skip them.
export const endpoint = process.env['DYNAMODB_ENDPOINT'];
if (endpoint === undefined && process.env['CI'] !== undefined) {
  throw new Error('DYNAMODB_ENDPOINT is not set: CI must run the DynamoDB integration tests');
}

export interface LocalStore<A extends Fields = Fields, P extends Fields = Fields> {
  store: ContentStore<A, P>;
  drop(): Promise<void>;
}

/**
 * A store on a fresh table in DynamoDB Local, with author `au-1` and the given
 * `fields` schemas. Call `drop` when done.
 */
export async function createLocalStore<A extends Fields = Fields, P extends Fields = Fields>(
  fields?: FieldsSchemas<A, P>
): Promise<LocalStore<A, P>> {
  const names = DEFAULT_KEY_NAMES;
  const tableName = `content-lambda-test-${crypto.randomUUID()}`;
  const raw = new DynamoDBClient({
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
  const store = createContentStore({
    client: DynamoDBDocumentClient.from(raw),
    tableName,
    prefix: 'site',
    ...(fields === undefined ? {} : { fields }),
  });
  await store.authors.create({ id: 'au-1', slug: 'au-1', name: 'Author' });
  return {
    store,
    async drop() {
      await raw.send(new DeleteTableCommand({ TableName: tableName }));
      raw.destroy();
    },
  };
}
