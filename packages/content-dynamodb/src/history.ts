// An item's saved versions. Not exported from the package.
import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { ContentStatus } from '@bates-solutions/content-core';
import { decodeTableCursor, encodeCursor, historyKey, historyPartition } from './keys.js';
import type { ItemKind } from './keys.js';
import { TOKEN, keyOf, limitOf, storedOf, tokenOf, withToken } from './shared.js';
import type { Context, Step } from './shared.js';
import type { HistoryEntry, HistoryPage, ListOptions } from './store.js';

/** Versions kept per item when the store's `history.keep` isn't given. */
export const DEFAULT_HISTORY = 20;
/** The most `history.keep` may be: `remove` deletes them all in its transaction. */
export const MAX_HISTORY = 50;

/** The store's `history.keep`, checked: a whole number from 0 (off) to {@link MAX_HISTORY}. */
export function keepOf(keep: number | undefined): number {
  const value = keep ?? DEFAULT_HISTORY;
  if (!Number.isInteger(value) || value < 0 || value > MAX_HISTORY) {
    throw new RangeError(`history.keep must be a whole number from 0 to ${String(MAX_HISTORY)}`);
  }
  return value;
}

/**
 * The writes that keep `item` as it was at `rev`, before a content change
 * replaces it, and drop the version `keep` revisions older. Revisions count
 * up by one, so the dropped key is known without a read, and the item never
 * holds more than `keep` versions while `keep` stays the same.
 */
export function snapshotSteps(
  ctx: Context,
  kind: ItemKind,
  keep: number,
  item: { id: string },
  rev: number,
  token: string | undefined
): Step[] {
  if (keep === 0) return [];
  const { table, prefix, names } = ctx;
  const steps: Step[] = [
    {
      write: {
        Put: {
          TableName: table,
          Item: {
            ...item,
            ...keyOf(names, historyKey(prefix, kind, item.id, rev)),
            kind: 'history',
            rev,
            ...withToken(token),
          },
        },
      },
      onFail: 'conflict',
    },
  ];
  if (rev - keep >= 1) {
    steps.push({
      write: {
        Delete: {
          TableName: table,
          Key: keyOf(names, historyKey(prefix, kind, item.id, rev - keep)),
        },
      },
      onFail: 'conflict',
    });
  }
  return steps;
}

/** The deletes of every version an item at `rev` can still hold, for its remove. */
export function historyDeletes(
  ctx: Context,
  kind: ItemKind,
  keep: number,
  id: string,
  rev: number
): Step[] {
  const { table, prefix, names } = ctx;
  const steps: Step[] = [];
  for (let at = Math.max(1, rev - keep); at < rev; at += 1) {
    steps.push({
      write: { Delete: { TableName: table, Key: keyOf(names, historyKey(prefix, kind, id, at)) } },
      onFail: 'conflict',
    });
  }
  return steps;
}

/** The token condition: versions of this incarnation of the id only. */
function sameIncarnation(token: string | undefined): {
  expression: string;
  values: Record<string, unknown>;
} {
  return token === undefined
    ? { expression: 'attribute_not_exists(#token)', values: {} }
    : { expression: '#token = :token', values: { ':token': token } };
}

/**
 * One page of an item's versions, newest first, without their bodies. Only
 * versions of the item's current incarnation (`token`) are given: an id
 * reused after a remove doesn't show the earlier item's.
 */
export async function historyPage(
  ctx: Context,
  kind: ItemKind,
  id: string,
  token: string | undefined,
  options: ListOptions
): Promise<HistoryPage> {
  const { client, table, prefix, names } = ctx;
  const partition = historyPartition(prefix, kind, id);
  let start: Record<string, string> | undefined;
  if (options.cursor !== undefined) {
    start = decodeTableCursor(options.cursor, names, partition);
    if (start === undefined) throw new RangeError('cursor is not from this list');
  }
  const same = sameIncarnation(token);
  const out = await client.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: '#pk = :pk',
      FilterExpression: same.expression,
      ProjectionExpression: '#pk, #sk, #rev, #updatedAt, #title, #slug, #status',
      ExpressionAttributeNames: {
        '#pk': names.pk,
        '#sk': names.sk,
        '#rev': 'rev',
        '#updatedAt': 'updatedAt',
        '#title': 'title',
        '#slug': 'slug',
        '#status': 'status',
        '#token': TOKEN,
      },
      ExpressionAttributeValues: { ':pk': partition, ...same.values },
      ScanIndexForward: false,
      Limit: limitOf(options.limit, 20),
      ExclusiveStartKey: start,
    })
  );
  const items: HistoryEntry[] = (out.Items ?? []).map((rec) => ({
    rev: Number(rec['rev']),
    updatedAt: String(rec['updatedAt']),
    title: String(rec['title']),
    slug: String(rec['slug']),
    status: rec['status'] as ContentStatus,
  }));
  const page: HistoryPage = { items };
  if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
  return page;
}

/** The item as it was at `rev`, if that version of this incarnation is kept. */
export async function versionAt(
  ctx: Context,
  kind: ItemKind,
  id: string,
  rev: number,
  token: string | undefined
): Promise<{ item: unknown; rev: number } | undefined> {
  const { client, table, prefix, names } = ctx;
  if (!Number.isSafeInteger(rev) || rev < 1) return undefined;
  const out = await client.send(
    new GetCommand({
      TableName: table,
      Key: keyOf(names, historyKey(prefix, kind, id, rev)),
      ConsistentRead: true,
    })
  );
  if (out.Item === undefined || tokenOf(out.Item) !== token) return undefined;
  return storedOf(out.Item, [names.pk, names.sk, 'kind', 'rev', TOKEN]);
}
