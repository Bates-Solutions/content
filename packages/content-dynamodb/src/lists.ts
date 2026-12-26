// Reading several index partitions as one list. Not exported from the package.
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { CONTENT_STATUSES } from '@bates-solutions/content-core';
import type { ContentStatus } from '@bates-solutions/content-core';
import { decodeMergedCursor, encodeMergedCursor } from './keys.js';
import type { MergedStart } from './keys.js';
import { limitOf } from './shared.js';
import type { Context } from './shared.js';
import type { ListOptions } from './store.js';

/** One partition of a merged list, and the status it holds. */
export interface MergeSource {
  status: ContentStatus;
  partition: string;
}

/** An index record from a merged list, with the status of the partition it came from. */
export interface MergedRecord {
  status: ContentStatus;
  rec: Record<string, unknown>;
}

/**
 * The statuses to list: each once, in the order given. Throws a RangeError for
 * an empty list or a name that isn't a status, since callers may be plain
 * JavaScript or pass a query string through.
 */
export function statusesOf(statuses: readonly ContentStatus[]): ContentStatus[] {
  const known: readonly string[] = CONTENT_STATUSES;
  const unique = [...new Set(statuses)];
  if (unique.length === 0) throw new RangeError('statuses must name at least one status');
  const unknown = unique.find((status) => !known.includes(status));
  if (unknown !== undefined) throw new RangeError(`${unknown} is not a status`);
  return unique;
}

/**
 * One page of several index partitions merged into one list, newest first by
 * the index sort key (a status's time, then the id). Each partition is queried
 * for up to `limit` records from where the cursor left it; the page takes the
 * first `limit` of them all, but none older than the last record read from a
 * partition that has more: a Query stops at 1 MB, so a partition can come back
 * short with newer records still unread. The cursor holds, for each partition, the key of
 * the last record taken from it, `true` when none has been taken yet, or
 * `false` when it is used up, so no record is skipped or given twice.
 *
 * `fits` checks a cursor's key against the partition it claims to continue,
 * so a cursor can't move a query into another site, kind or status.
 */
export async function mergedPage(
  ctx: Context,
  sources: readonly MergeSource[],
  options: ListOptions,
  fits: (source: MergeSource, key: Record<string, string>) => boolean
): Promise<{ records: MergedRecord[]; cursor?: string }> {
  const { client, table, names } = ctx;
  const limit = limitOf(options.limit, 20);
  let starts: Record<string, MergedStart>;
  if (options.cursor === undefined) {
    starts = Object.fromEntries(sources.map((s) => [s.status, true]));
  } else {
    const decoded = decodeMergedCursor(
      options.cursor,
      names,
      sources.map((s) => s.status),
      (status, key) => {
        const source = sources.find((s) => s.status === status);
        return source !== undefined && fits(source, key);
      }
    );
    if (decoded === undefined) throw new RangeError('cursor is not from this list');
    starts = decoded;
  }

  const reads = await Promise.all(
    sources.map(async (source) => {
      const start = starts[source.status];
      if (start === false || start === undefined) return { source, items: [], more: false };
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          IndexName: names.gsi1,
          KeyConditionExpression: '#gpk = :gpk',
          ExpressionAttributeNames: { '#gpk': names.gsi1pk },
          ExpressionAttributeValues: { ':gpk': source.partition },
          ScanIndexForward: false,
          Limit: limit,
          ExclusiveStartKey: start === true ? undefined : start,
        })
      );
      return { source, items: out.Items ?? [], more: out.LastEvaluatedKey !== undefined };
    })
  );

  const sortKey = (rec: Record<string, unknown>) => String(rec[names.gsi1sk]);
  const all: MergedRecord[] = reads.flatMap(({ source, items }) =>
    items.map((rec) => ({ status: source.status, rec }))
  );
  // Newest first. Sort keys end in the id, so two records never tie.
  all.sort((a, b) => (sortKey(a.rec) < sortKey(b.rec) ? 1 : -1));
  // A partition with more to read holds nothing newer than its last record read,
  // so records at or above the newest such floor are safe to give now. The
  // floor's own partition always has a record there, so a page never comes back
  // empty while there is more.
  const floors = reads.flatMap(({ items, more }) => {
    const last = items.at(-1);
    return more && last !== undefined ? [sortKey(last)] : [];
  });
  const floor = floors.reduce<string | undefined>(
    (a, b) => (a === undefined || b > a ? b : a),
    undefined
  );
  const records = all.filter((r) => floor === undefined || sortKey(r.rec) >= floor).slice(0, limit);

  const next: Record<string, MergedStart> = {};
  let open = false;
  for (const { source, items, more } of reads) {
    const start = starts[source.status] ?? false;
    const taken = records.filter((r) => r.status === source.status);
    const last = taken.at(-1);
    let after: MergedStart;
    if (start === false) after = false;
    else if (last === undefined) after = items.length === 0 && !more ? false : start;
    else if (taken.length === items.length && !more) after = false;
    else after = indexKey(names, last.rec);
    next[source.status] = after;
    if (after !== false) open = true;
  }
  return open ? { records, cursor: encodeMergedCursor(next) } : { records };
}

/** The record's table and index key: where a query continues after it. */
function indexKey(names: Context['names'], rec: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    [names.pk, names.sk, names.gsi1pk, names.gsi1sk].map((name) => [name, String(rec[name])])
  );
}
