import { BatchGetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Article } from '@bates-solutions/content-core';
import {
  archivePartition,
  decodeArchiveCursor,
  encodeCursor,
  itemKey,
  membershipKey,
  membershipPartition,
  statusSortKey,
} from './keys.js';
import type { Key, TermKind } from './keys.js';
import { keyOf as keyFor, limitOf } from './shared.js';
import type { Context, Step } from './shared.js';
import type { ListOptions, ListPage, Stored } from './store.js';

/** The article fields that reference terms, and the kind each references. */
const TERM_FIELDS = [
  ['authorIds', 'author'],
  ['categoryIds', 'category'],
  ['tagIds', 'tag'],
] as const satisfies readonly (readonly [keyof Article, TermKind])[];

/** The article field that references each kind of term. */
const FIELD_OF = Object.fromEntries(TERM_FIELDS.map(([field, kind]) => [kind, field])) as Record<
  TermKind,
  (typeof TERM_FIELDS)[number][0]
>;

/**
 * The attribute on a term item that every new reference to it moves on. A term
 * remove is conditioned on the value it read, so a reference added after the
 * remove checked for memberships makes the remove fail. It is not a count:
 * dropping a reference doesn't touch the term, which keeps an article write
 * that swaps all its terms inside DynamoDB's 100-item transaction limit.
 */
export const REF_VERSION = 'refVersion';

/** The membership item for one of an article's terms. */
function membership(
  ctx: Context,
  article: Article,
  kind: TermKind,
  termId: string
): Record<string, unknown> {
  const { prefix, names } = ctx;
  const rec: Record<string, unknown> = {
    ...keyFor(names, membershipKey(prefix, kind, termId, article.id)),
    kind: 'membership',
    articleId: article.id,
  };
  // Only published articles are in the archive index, so it stays sparse.
  if (article.status === 'published') {
    rec[names.gsi1pk] = archivePartition(prefix, kind, termId);
    rec[names.gsi1sk] = statusSortKey(article);
  }
  return rec;
}

/**
 * The writes that take an article's memberships from `before` to `after`;
 * undefined is no article. Each newly referenced term is updated, conditioned
 * on existing, which moves its {@link REF_VERSION} on; a membership is written
 * only when it is new or its index keys change; dropped ones are deleted.
 */
export function membershipSteps(
  ctx: Context,
  before: Article | undefined,
  after: Article | undefined
): Step[] {
  const { table, prefix, names } = ctx;
  const keyOf = (key: Key) => keyFor(names, key);
  const terms: Step[] = [];
  const writes: Step[] = [];
  for (const [field, kind] of TERM_FIELDS) {
    const was = new Set(before?.[field] ?? []);
    const now = new Set(after?.[field] ?? []);
    for (const termId of now) {
      const next = membership(ctx, after as Article, kind, termId);
      if (!was.has(termId)) {
        terms.push({
          write: {
            Update: {
              TableName: table,
              Key: keyOf(itemKey(prefix, kind, termId)),
              UpdateExpression: 'ADD #refs :one',
              ConditionExpression: 'attribute_exists(#pk)',
              ExpressionAttributeNames: { '#refs': REF_VERSION, '#pk': names.pk },
              ExpressionAttributeValues: { ':one': 1 },
            },
          },
          onFail: 'term_missing',
          term: { kind, id: termId },
        });
      } else if (
        JSON.stringify(membership(ctx, before as Article, kind, termId)) === JSON.stringify(next)
      ) {
        continue;
      }
      writes.push({ write: { Put: { TableName: table, Item: next } }, onFail: 'conflict' });
    }
    for (const termId of was) {
      if (now.has(termId)) continue;
      writes.push({
        write: {
          Delete: {
            TableName: table,
            Key: keyOf(membershipKey(prefix, kind, termId, (before as Article).id)),
          },
        },
        onFail: 'conflict',
      });
    }
  }
  return [...terms, ...writes];
}

/** Batch-get rounds before giving up on keys DynamoDB keeps returning unprocessed. */
const BATCH_ATTEMPTS = 5;

/**
 * One page of a term's archive: its published articles, newest first. Reads
 * the archive index, then batch-gets the articles in the index's order. The
 * index is eventually consistent, so an article unpublished, removed or taken
 * off the term a moment ago is left out rather than shown.
 */
export async function listByTerm(
  ctx: Context,
  kind: TermKind,
  termId: string,
  options: ListOptions,
  stored: (rec: Record<string, unknown>) => Stored<Article>
): Promise<ListPage<Article>> {
  const { client, table, prefix, names } = ctx;
  const partition = archivePartition(prefix, kind, termId);
  const field = FIELD_OF[kind];
  let start: Record<string, string> | undefined;
  if (options.cursor !== undefined) {
    start = decodeArchiveCursor(
      options.cursor,
      names,
      partition,
      membershipPartition(prefix, kind, termId)
    );
    if (start === undefined) throw new RangeError('cursor is not from this list');
  }
  const out = await client.send(
    new QueryCommand({
      TableName: table,
      IndexName: names.gsi1,
      KeyConditionExpression: '#gpk = :gpk',
      ExpressionAttributeNames: { '#gpk': names.gsi1pk },
      ExpressionAttributeValues: { ':gpk': partition },
      ScanIndexForward: false,
      Limit: limitOf(options.limit, 20),
      ExclusiveStartKey: start,
    })
  );
  const ids = (out.Items ?? []).map((rec) => String(rec['articleId']));
  const found = new Map<string, Record<string, unknown>>();
  let keys = ids.map((id) => keyFor(names, itemKey(prefix, 'article', id)));
  for (let attempt = 0; keys.length > 0; attempt += 1) {
    if (attempt === BATCH_ATTEMPTS) {
      throw new Error(`articles stayed unprocessed after ${String(BATCH_ATTEMPTS)} batch reads`);
    }
    if (attempt > 0) await sleep(25 * 2 ** attempt);
    const got = await client.send(
      new BatchGetCommand({ RequestItems: { [table]: { Keys: keys, ConsistentRead: true } } })
    );
    for (const rec of got.Responses?.[table] ?? []) found.set(String(rec['id']), rec);
    keys = (got.UnprocessedKeys?.[table]?.Keys ?? []) as Record<string, string>[];
  }
  const items: Stored<Article>[] = [];
  for (const id of ids) {
    const rec = found.get(id);
    if (rec === undefined) continue;
    const article = stored(rec);
    // The index may lag a write: keep only what still belongs in the archive.
    if (article.item.status === 'published' && article.item[field].includes(termId)) {
      items.push(article);
    }
  }
  const page: ListPage<Article> = { items };
  if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
  return page;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
