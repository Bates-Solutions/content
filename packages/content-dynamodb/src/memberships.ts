import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { Article, ContentStatus } from '@bates-solutions/content-core';
import {
  archivePartition,
  decodeArchiveCursor,
  encodeCursor,
  itemKey,
  membershipKey,
  membershipPartition,
  statusPartition,
  statusSortKey,
  termStatusPartition,
} from './keys.js';
import type { Key, TermKind } from './keys.js';
import { mergedPage, statusesOf } from './lists.js';
import {
  REMOVED,
  batchGet,
  isRemoved,
  keyOf as keyFor,
  limitOf,
  revIs,
  transact,
} from './shared.js';
import type { Context, Step } from './shared.js';
import type { ListOptions, ListPage, ReindexResult, Stored } from './store.js';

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
  // Authors are indexed in every status, for an admin's by-author list. Other
  // terms only when published (their archive), so the index stays sparse.
  if (kind === 'author' || article.status === 'published') {
    rec[names.gsi1pk] = termStatusPartition(prefix, kind, termId, article.status);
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
              // A removed term's tombstone doesn't count.
              ConditionExpression: 'attribute_exists(#pk) AND attribute_not_exists(#removed)',
              ExpressionAttributeNames: {
                '#refs': REF_VERSION,
                '#pk': names.pk,
                '#removed': REMOVED,
              },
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

/**
 * One page of a term's archive: its published articles, newest first. Reads
 * the archive index, then batch-gets the articles in the index's order. The
 * index is eventually consistent, so an article unpublished, removed or taken
 * off the term a moment ago is left out rather than shown.
 */
export async function listByTerm<T extends Article>(
  ctx: Context,
  kind: TermKind,
  termId: string,
  options: ListOptions,
  stored: (rec: Record<string, unknown>) => Stored<T>
): Promise<ListPage<T>> {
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
  const recs = await batchGet(
    ctx,
    ids.map((id) => keyFor(names, itemKey(prefix, 'article', id)))
  );
  for (const rec of recs) if (!isRemoved(rec)) found.set(String(rec['id']), rec);
  const items: Stored<T>[] = [];
  for (const id of ids) {
    const rec = found.get(id);
    if (rec === undefined) continue;
    const article = stored(rec);
    // The index may lag a write: keep only what still belongs in the archive.
    if (article.item.status === 'published' && article.item[field].includes(termId)) {
      items.push(article);
    }
  }
  const page: ListPage<T> = { items };
  if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
  return page;
}

/**
 * One page of an author's articles in the given statuses, merged newest first
 * like a list of several statuses. Reads the author's index partitions, then
 * batch-gets the articles in that order. The index is eventually consistent,
 * so an article whose status or authors changed a moment ago, or that was
 * removed, is left out rather than shown in the wrong list.
 */
export async function listByAuthor<T extends Article>(
  ctx: Context,
  authorId: string,
  statuses: readonly ContentStatus[],
  options: ListOptions,
  stored: (rec: Record<string, unknown>) => Stored<T>
): Promise<ListPage<T>> {
  const { prefix, names } = ctx;
  const members = membershipPartition(prefix, 'author', authorId);
  const { records, cursor } = await mergedPage(
    ctx,
    statusesOf(statuses).map((status) => ({
      status,
      partition: termStatusPartition(prefix, 'author', authorId, status),
    })),
    options,
    (source, key) => key[names.gsi1pk] === source.partition && key[names.pk] === members
  );
  const ids = [...new Set(records.map(({ rec }) => String(rec['articleId'])))];
  const found = new Map<string, Record<string, unknown>>();
  const recs = await batchGet(
    ctx,
    ids.map((id) => keyFor(names, itemKey(prefix, 'article', id)))
  );
  for (const rec of recs) if (!isRemoved(rec)) found.set(String(rec['id']), rec);
  const items: Stored<T>[] = [];
  const seen = new Set<string>();
  for (const { status, rec: member } of records) {
    const id = String(member['articleId']);
    const rec = found.get(id);
    if (rec === undefined || seen.has(id)) continue;
    const article = stored(rec);
    // The index may lag a write: keep only what still belongs in this list.
    if (article.item.status === status && article.item.authorIds.includes(authorId)) {
      seen.add(id);
      items.push(article);
    }
  }
  const page: ListPage<T> = { items };
  if (cursor !== undefined) page.cursor = cursor;
  return page;
}

/** The statuses whose author memberships were not indexed before every status was. */
const UNINDEXED: readonly ContentStatus[] = ['draft', 'in_review', 'scheduled', 'archived'];

/** How often the reindex tries an article that keeps changing under it. */
const REINDEX_TRIES = 3;

/**
 * Writes the by-author index entries of unpublished articles saved before
 * author memberships were indexed in every status. Each article's memberships
 * are rewritten in a transaction that checks the article's revision. An
 * article saved meanwhile is read again and retried: its save need not have
 * written the entries, since a save leaves them alone when their keys don't
 * change (a scheduled or archived article's title edit, say). One removed or
 * published meanwhile is skipped, as its save handled the entries. Ids still
 * changing after {@link REINDEX_TRIES} tries are reported in `conflicts`;
 * running it again is safe.
 */
export async function reindexAuthorMemberships(ctx: Context): Promise<ReindexResult> {
  const { client, table, prefix, names } = ctx;
  const result: ReindexResult = { updated: 0, conflicts: [] };
  for (const status of UNINDEXED) {
    let start: Record<string, unknown> | undefined;
    do {
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          IndexName: names.gsi1,
          KeyConditionExpression: '#gpk = :gpk',
          ExpressionAttributeNames: { '#gpk': names.gsi1pk },
          ExpressionAttributeValues: { ':gpk': statusPartition(prefix, 'article', status) },
          Limit: 100,
          ExclusiveStartKey: start,
        })
      );
      for (const rec of out.Items ?? []) {
        const id = String(rec['id']);
        const outcome = await reindexOne(ctx, id, rec);
        if (outcome === 'updated') result.updated += 1;
        else if (outcome === 'conflict') result.conflicts.push(id);
      }
      start = out.LastEvaluatedKey;
    } while (start !== undefined);
  }
  return result;
}

/** One article's author entries, retried with a fresh read while it keeps changing. */
async function reindexOne(
  ctx: Context,
  id: string,
  first: Record<string, unknown>
): Promise<'updated' | 'skipped' | 'conflict'> {
  const { client, table, prefix, names } = ctx;
  const key = keyFor(names, itemKey(prefix, 'article', id));
  let rec: Record<string, unknown> | undefined = first;
  for (let tries = 0; tries < REINDEX_TRIES; tries += 1) {
    if (rec === undefined || isRemoved(rec)) return 'skipped';
    const article = rec as unknown as Article;
    if (article.status === 'published' || article.authorIds.length === 0) return 'skipped';
    const written = await transact(client, [
      {
        write: { ConditionCheck: { TableName: table, Key: key, ...revIs(Number(rec['rev'])) } },
        onFail: 'conflict',
      },
      ...article.authorIds.map((authorId): Step => ({
        write: { Put: { TableName: table, Item: membership(ctx, article, 'author', authorId) } },
        onFail: 'conflict',
      })),
    ]);
    if (written.ok) return 'updated';
    const out = await client.send(
      new GetCommand({ TableName: table, Key: key, ConsistentRead: true })
    );
    rec = out.Item;
  }
  return 'conflict';
}
