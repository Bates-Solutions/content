// Test tables in DynamoDB Local. Set DYNAMODB_ENDPOINT (CI runs the
// amazon/dynamodb-local service container; see the README for running it by
// hand). Without it the integration tests skip, except in CI, where a missing
// endpoint fails them rather than passing silently.
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { KeyNames } from '../keys.js';
import { DEFAULT_KEY_NAMES } from '../keys.js';

export const endpoint = process.env['DYNAMODB_ENDPOINT'];

if (endpoint === undefined && process.env['CI'] !== undefined) {
  throw new Error('DYNAMODB_ENDPOINT is not set: CI must run the DynamoDB integration tests');
}

let raw: DynamoDBClient | undefined;

export function documentClient(): DynamoDBDocumentClient {
  raw ??= new DynamoDBClient({
    ...(endpoint === undefined ? {} : { endpoint }),
    region: 'local',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  return DynamoDBDocumentClient.from(raw);
}

/** Creates a fresh table with the given key names; returns its name and a cleanup. */
export async function createTable(
  names: KeyNames = DEFAULT_KEY_NAMES
): Promise<{ tableName: string; drop: () => Promise<void> }> {
  const tableName = `content-test-${crypto.randomUUID()}`;
  const client = documentClient();
  await client.send(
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
  return {
    tableName,
    drop: async () => {
      await client.send(new DeleteTableCommand({ TableName: tableName }));
    },
  };
}
