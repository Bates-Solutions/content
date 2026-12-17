import { GetCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  isTemporaryRedirect,
  normalizePath,
  planRedirect,
  redirectSchema,
  sitePath,
} from '@bates-solutions/content-core';
import type { Redirect, RedirectRule, RedirectStatus } from '@bates-solutions/content-core';
import {
  decodeTableCursor,
  encodeCursor,
  pathPart,
  redirectKey,
  redirectListKey,
  redirectListPartition,
  redirectTargetPartition,
} from './keys.js';
import {
  absent,
  batchGet,
  fail,
  isRemoved,
  keyOf,
  limitOf,
  live,
  newToken,
  parseWith,
  storedOf,
  TOKEN,
  tokenOf,
  tombstone,
  transact,
  utc,
  vacant,
} from './shared.js';
import type { Context, Step } from './shared.js';
import type { ListOptions, ListPage, ReadOptions, StoreResult, Stored } from './store.js';

/** A redirect to add or change. `status` defaults to 301. */
export interface RedirectInput {
  /** The old path; normalized before it is stored. */
  from: string;
  /**
   * Where it goes: a path on the site (normalized), or an absolute http(s)
   * URL. With `siteOrigins` set, a URL on one of them is stored as its path,
   * without its `#fragment` (a path can't hold one).
   */
  to: string;
  status?: RedirectStatus | undefined;
}

/** What a `put` expects to find at the path. */
export interface PutRedirectOptions {
  /**
   * The revision the caller read, so a stale write never overwrites: a number
   * refuses a path with no redirect (`not_found`) or one at another revision
   * (`conflict`), and `'new'` refuses a path that already has one (`exists`).
   * Left out, `put` adds the redirect or changes whatever is there.
   */
  rev?: number | 'new' | undefined;
}

/** A redirect `put` wrote. */
export type PutRedirect = Stored<Redirect> & {
  /**
   * True when some redirects into the path didn't fit in the transaction and
   * still point at it: put the redirect again to rewrite more of them.
   */
  remaining: boolean;
};

export interface RedirectRepository {
  /**
   * Adds the redirect, or changes the one from the same path, collapsing
   * chains through permanent redirects as `planRedirect` in content-core
   * describes: the redirect and the redirects it rewrites are written in one
   * transaction, conditioned on what was read. Rewrites that don't fit in the
   * transaction are left pointing at the path, one hop longer. Fails with
   * `self`, `loop` or `too_long` as planRedirect does, `too_many` when the
   * redirect and its checks alone don't fit, and `conflict` when a racing write
   * changed a redirect it read. With `options.rev`, the redirect must be the
   * one the caller read, checked in the same transaction.
   */
  put(
    input: RedirectInput,
    now: string,
    options?: PutRedirectOptions
  ): Promise<StoreResult<PutRedirect>>;
  /**
   * The redirect from the path, read strongly consistent unless
   * `options.consistent` is false. The path is normalized first.
   */
  get(path: string, options?: ReadOptions): Promise<Stored<Redirect> | undefined>;
  /**
   * Removes the redirect from the path. Redirects to it stay. A path removed
   * and given a redirect again carries on from the removed one's revisions,
   * so a `rev` read before the removal never matches the new redirect.
   */
  remove(from: string, rev: number): Promise<StoreResult<null>>;
  /** Every redirect, by the path it comes from. */
  list(options?: ListOptions): Promise<ListPage<Redirect>>;
}

/** The most writes and checks in one transaction, DynamoDB's limit. */
export const MAX_TRANSACTION_ITEMS = 100;

/** A stored redirect as planRedirect sees it, with the record it was read from. */
interface Read extends RedirectRule {
  rec: Record<string, unknown>;
}

/**
 * The site's path redirects. `origins` are the site's own origins (see
 * `siteOrigins`); `maxItems` lowers the transaction limit, for tests.
 */
export function redirectRepository(
  ctx: Context,
  origins: readonly string[] | undefined,
  maxItems = MAX_TRANSACTION_ITEMS
): RedirectRepository {
  const { client, table, prefix, names } = ctx;
  const internal = [names.pk, names.sk, names.gsi1pk, names.gsi1sk, 'kind', 'rev', TOKEN];
  // Throws now, rather than on the first put, when an origin is malformed.
  if (origins !== undefined) sitePath('/', origins);

  const stored = (rec: Record<string, unknown>) => storedOf(rec, internal) as Stored<Redirect>;

  /** The redirect record, indexed under its target when that is a path. */
  const record = (
    redirect: Redirect,
    rev: number,
    token: string | undefined
  ): Record<string, unknown> => ({
    ...keyOf(names, redirectKey(prefix, redirect.from)),
    ...(redirect.to.startsWith('/')
      ? {
          [names.gsi1pk]: redirectTargetPartition(prefix, redirect.to),
          [names.gsi1sk]: pathPart(redirect.from),
        }
      : {}),
    kind: 'redirect',
    rev,
    [TOKEN]: token ?? newToken(),
    ...redirect,
  });

  /**
   * The record is still the one read: the same revision and the same
   * incarnation. Before tombstones, revisions started again at 1 when a path
   * was removed and given a redirect again; the incarnation still tells those
   * apart.
   */
  const unchanged = (rec: Record<string, unknown>): Record<string, unknown> => ({
    ConditionExpression: '#rev = :rev AND #token = :token',
    ExpressionAttributeNames: { '#rev': 'rev', '#token': TOKEN },
    ExpressionAttributeValues: { ':rev': Number(rec['rev']), ':token': tokenOf(rec) ?? '' },
  });

  /**
   * What is stored for a normalized path: the redirect, its tombstone or
   * nothing. Strongly consistent unless `consistent` is false.
   */
  const read = async (
    path: string,
    consistent = true
  ): Promise<Record<string, unknown> | undefined> => {
    const out = await client.send(
      new GetCommand({
        TableName: table,
        Key: keyOf(names, redirectKey(prefix, path)),
        ConsistentRead: consistent,
      })
    );
    // A cut key ends in the path's hash; check the path itself all the same.
    return out.Item?.['from'] === path ? out.Item : undefined;
  };

  /** The record of the redirect from a normalized path; undefined once removed. */
  const fetch = async (
    path: string,
    consistent = true
  ): Promise<Record<string, unknown> | undefined> => live(await read(path, consistent));

  const ruleOf = (rec: Record<string, unknown>): Read => {
    const { item } = stored(rec);
    return { from: item.from, to: item.to, status: item.status, rec };
  };

  /**
   * The redirects to `path`, found in the index, up to as many as one
   * transaction holds (no more can be rewritten), as they are now. The index
   * is eventually consistent: one added a moment ago may be missing. Each
   * rewrite is conditioned on the revision and incarnation read here.
   */
  const incomingTo = async (path: string): Promise<Read[]> => {
    const found: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          IndexName: names.gsi1,
          KeyConditionExpression: '#gpk = :gpk',
          ExpressionAttributeNames: { '#gpk': names.gsi1pk },
          ExpressionAttributeValues: { ':gpk': redirectTargetPartition(prefix, path) },
          ExclusiveStartKey: start,
        })
      );
      for (const rec of out.Items ?? []) found.push(String(rec['from']));
      start = out.LastEvaluatedKey;
    } while (start !== undefined && found.length < maxItems);
    // The index may still list a redirect that has moved on, such as one a
    // put just rewrote: read each again, strongly consistent, so its checks
    // use its revision now. planRedirect keeps only those still pointing at
    // the path.
    const recs = await batchGet(
      ctx,
      found.slice(0, maxItems).map((from) => keyOf(names, redirectKey(prefix, from)))
    );
    // A tombstone has no target, so planRedirect would drop it anyway; leaving
    // it out here keeps a removed redirect from ever reaching it as a rule.
    const current = new Map(
      recs.filter((rec) => !isRemoved(rec)).map((rec) => [String(rec['from']), rec])
    );
    return found.slice(0, maxItems).flatMap((from) => {
      const rec = current.get(from);
      return rec === undefined ? [] : [ruleOf(rec)];
    });
  };

  /** Parses the input: both paths normalized, a target on the site's own origins made a path. */
  const parse = (input: RedirectInput, at: string): StoreResult<Redirect> => {
    const target = input.to.startsWith('/')
      ? (normalizePath(input.to) ?? input.to)
      : origins === undefined
        ? input.to
        : (sitePath(input.to, origins) ?? input.to);
    return parseWith(redirectSchema, {
      from: normalizePath(input.from) ?? input.from,
      to: target,
      status: input.status,
      createdAt: at,
      updatedAt: at,
    });
  };

  return {
    async put(input, now, options = {}) {
      const at = utc(now);
      const parsed = parse(input, at);
      if (!parsed.ok) return parsed;
      const next = parsed.value;
      const prior = await read(next.from);
      const current = live(prior);
      // The write below is conditioned on what was read here, so these hold when it lands.
      const expected = options.rev;
      if (expected === 'new' && current !== undefined) return fail('exists');
      if (typeof expected === 'number') {
        if (current === undefined) return fail('not_found');
        if (Number(current['rev']) !== expected) return fail('conflict');
      }
      // A temporary redirect rewrites nothing, so it needs no incoming read.
      const incoming = isTemporaryRedirect(next.status) ? [] : await incomingTo(next.from);

      const looked = new Map<string, Record<string, unknown> | undefined>();
      const plan = await planRedirect(
        next,
        async (path) => {
          const rec = looked.has(path) ? looked.get(path) : await fetch(path);
          looked.set(path, rec);
          return rec === undefined ? undefined : ruleOf(rec);
        },
        incoming
      );
      if (!plan.ok) return fail(plan.error);

      // A path used before carries on from the removed redirect's revisions.
      const { condition, rev } =
        current === undefined
          ? vacant(names, prior)
          : { condition: unchanged(current), rev: Number(current['rev']) + 1 };
      const redirect: Redirect = {
        ...next,
        to: plan.redirect.to,
        createdAt: current === undefined ? at : stored(current).item.createdAt,
      };
      const steps: Step[] = [
        {
          write: {
            Put: {
              TableName: table,
              Item: record(redirect, rev, current === undefined ? undefined : tokenOf(current)),
              ...condition,
            },
          },
          onFail: 'conflict',
        },
      ];
      if (current === undefined) {
        steps.push({
          write: {
            Put: {
              TableName: table,
              Item: {
                ...keyOf(names, redirectListKey(prefix, next.from)),
                kind: 'redirectEntry',
                from: next.from,
              },
            },
          },
          onFail: 'conflict',
        });
      }
      for (const [path, rec] of looked) {
        steps.push({
          write: {
            ConditionCheck: {
              TableName: table,
              Key: keyOf(names, redirectKey(prefix, path)),
              ...(rec === undefined ? absent(names) : unchanged(rec)),
            },
          },
          onFail: 'conflict',
        });
      }
      if (steps.length > maxItems) return fail('too_many');
      // A path with more redirects into it than fit keeps the rest as they
      // are: each takes one hop more, as one the index missed would.
      const fit = plan.rewrites.slice(0, maxItems - steps.length);
      for (const rewrite of fit) {
        // Only a stale index read can put a redirect in both a check and a
        // write: the revision it was rewritten from is out of date, and
        // DynamoDB refuses a transaction that names an item twice.
        if (looked.has(rewrite.from)) return fail('conflict');
        const { item, rev: was } = stored(rewrite.rec);
        steps.push({
          write: {
            Put: {
              TableName: table,
              Item: record(
                { ...item, to: rewrite.to, updatedAt: at },
                was + 1,
                tokenOf(rewrite.rec)
              ),
              ...unchanged(rewrite.rec),
            },
          },
          onFail: 'conflict',
        });
      }

      const result = await transact(client, steps);
      if (!result.ok) return result;
      return {
        ok: true,
        value: { item: redirect, rev, remaining: fit.length < plan.rewrites.length },
      };
    },

    async get(path, options = {}) {
      const from = normalizePath(path);
      if (from === undefined) return undefined;
      const rec = await fetch(from, options.consistent !== false);
      return rec === undefined ? undefined : stored(rec);
    },

    async remove(from, rev) {
      const path = normalizePath(from);
      const rec = path === undefined ? undefined : await fetch(path);
      if (path === undefined || rec === undefined) return fail('not_found');
      if (Number(rec['rev']) !== rev) return fail('conflict');
      return transact(client, [
        {
          // A tombstone, not a delete, so the path's revisions are never handed out
          // again. It keeps `from`, which reads check against a cut key.
          write: {
            Put: {
              TableName: table,
              Item: tombstone(names, redirectKey(prefix, path), 'redirect', Number(rec['rev']), {
                from: path,
              }),
              ...unchanged(rec),
            },
          },
          onFail: 'conflict',
        },
        {
          write: { Delete: { TableName: table, Key: keyOf(names, redirectListKey(prefix, path)) } },
          onFail: 'conflict',
        },
      ]);
    },

    async list(options = {}) {
      const partition = redirectListPartition(prefix);
      let start: Record<string, string> | undefined;
      if (options.cursor !== undefined) {
        start = decodeTableCursor(options.cursor, names, partition);
        if (start === undefined) throw new RangeError('cursor is not from this list');
      }
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': names.pk },
          ExpressionAttributeValues: { ':pk': partition },
          ConsistentRead: true,
          ScanIndexForward: true,
          Limit: limitOf(options.limit, 20),
          ExclusiveStartKey: start,
        })
      );
      const paths = (out.Items ?? []).map((rec) => String(rec['from']));
      const recs = await batchGet(
        ctx,
        paths.map((path) => keyOf(names, redirectKey(prefix, path)))
      );
      const byPath = new Map(
        recs.filter((rec) => !isRemoved(rec)).map((rec) => [String(rec['from']), rec])
      );
      const items: Stored<Redirect>[] = [];
      for (const path of paths) {
        const rec = byPath.get(path);
        // Removed between the two reads.
        if (rec !== undefined) items.push(stored(rec));
      }
      const page: ListPage<Redirect> = { items };
      if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
      return page;
    },
  };
}
