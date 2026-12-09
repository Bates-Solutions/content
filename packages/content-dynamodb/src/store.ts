import { GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  WORKFLOW_FIELDS,
  articleSchema,
  pageSchema,
  publishIfDue,
  toUtcTimestamp,
  transition,
} from '@bates-solutions/content-core';
import type {
  Actor,
  Article,
  ContentStatus,
  Page,
  WorkflowAction,
  WorkflowError,
  WorkflowState,
} from '@bates-solutions/content-core';
import {
  DEFAULT_KEY_NAMES,
  assertPrefix,
  decodeCursor,
  encodeCursor,
  itemKey,
  slugKey,
  statusPartition,
  statusSortKey,
} from './keys.js';
import type { ItemKind, Key, KeyNames } from './keys.js';

export interface ContentStoreConfig {
  /**
   * A document client with default unmarshalling: `wrapNumbers` is refused,
   * since revisions and numeric fields must come back as numbers. Other
   * marshalling options don't matter: items are written without `undefined`.
   */
  client: DynamoDBDocumentClient;
  tableName: string;
  /** This site's key prefix; one prefix is one site. See {@link assertPrefix}. */
  prefix: string;
  keyNames?: Partial<KeyNames> | undefined;
}

/** An item with its revision. Pass `rev` back to change it: a stale one is a `conflict`. */
export interface Stored<T> {
  item: T;
  rev: number;
}

export interface Issue {
  path: PropertyKey[];
  message: string;
}

export type StoreError =
  /** No item with that id. */
  | 'not_found'
  /** The item changed since it was read (its `rev` moved on), or a racing write won. */
  | 'conflict'
  /** An item with that id already exists. */
  | 'exists'
  /** Another item already has the slug (among its siblings, for pages). */
  | 'slug_taken'
  | WorkflowError;

export type StoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: StoreError }
  | { ok: false; error: 'invalid'; issues: Issue[] };

type WorkflowField = (typeof WORKFLOW_FIELDS)[number];
/** Fields the store sets itself: the workflow fields and the audit times. */
type Managed = WorkflowField | 'createdAt' | 'updatedAt';

/** A new article: it starts as a draft owned by `ownerId`. */
export type NewArticle = Omit<Article, Managed> & { ownerId: string };
/** Content changes. `undefined` clears an optional field; workflow fields change only through `act`. */
export type ArticleChanges = Partial<Omit<Article, Managed | 'id'>>;
export type NewPage = Omit<Page, Managed> & { ownerId: string };
export type PageChanges = Partial<Omit<Page, Managed | 'id'>>;

export interface ListOptions {
  /** 1 to 100; default 20. */
  limit?: number | undefined;
  /** The `cursor` of the previous page. */
  cursor?: string | undefined;
}

export interface ListPage<T> {
  items: Stored<T>[];
  /** Present when there may be more: pass it back for the next page. */
  cursor?: string;
}

export interface ItemRepository<T, N, C> {
  /** Writes a new draft and claims its slug, in one transaction. */
  create(input: N, now: string): Promise<StoreResult<Stored<T>>>;
  /** Strongly consistent read by id. */
  get(id: string): Promise<Stored<T> | undefined>;
  /** Changes content fields; moves the slug claim when the slug (or a page's parent) changes. */
  update(id: string, rev: number, changes: C, now: string): Promise<StoreResult<Stored<T>>>;
  /** Applies a workflow action (see `transition` in content-core). */
  act(
    id: string,
    rev: number,
    action: WorkflowAction,
    actor: Actor,
    now: string
  ): Promise<StoreResult<Stored<T>>>;
  /** Deletes the item and frees its slug. Whether a published item may go is the caller's rule. */
  remove(id: string, rev: number): Promise<StoreResult<null>>;
  /**
   * One status's items from the index: newest first, except `scheduled`, which
   * lists the soonest first. Index reads are eventually consistent, so a write
   * may take a moment to show.
   */
  list(status: ContentStatus, options?: ListOptions): Promise<ListPage<T>>;
  /**
   * Publishes scheduled items whose time has come, up to `limit` (default 100)
   * per call; for the scheduled-publish runner. An item changed since the index
   * read is skipped, so a racing edit wins. A write that throws doesn't stop
   * the rest: it lands in `failed`, and the item stays due for the next run.
   * `published` lists every id this call published, for post-publish work.
   */
  publishDue(now: string, options?: { limit?: number | undefined }): Promise<PublishDueResult>;
}

export interface PublishDueResult {
  published: string[];
  failed: { id: string; error: unknown }[];
}

export interface ArticleRepository extends ItemRepository<Article, NewArticle, ArticleChanges> {
  getBySlug(slug: string): Promise<Stored<Article> | undefined>;
}

export interface PageRepository extends ItemRepository<Page, NewPage, PageChanges> {
  /** A page's slug is unique among its siblings, so the parent is part of the lookup. */
  getBySlug(slug: string, parentId?: string): Promise<Stored<Page> | undefined>;
}

export interface ContentStore {
  articles: ArticleRepository;
  pages: PageRepository;
}

/**
 * Articles and pages for one site, stored in the host's table under `prefix`.
 * The table needs the keys and index described by {@link KeyNames}.
 */
export function createContentStore(config: ContentStoreConfig): ContentStore {
  assertPrefix(config.prefix);
  assertDefaultUnmarshalling(config.client);
  const ctx: Context = {
    client: config.client,
    table: config.tableName,
    prefix: config.prefix,
    names: keyNamesOf(config.keyNames),
  };
  return {
    articles: repository<Article, NewArticle, ArticleChanges>(
      ctx,
      'article',
      articleSchema,
      () => undefined
    ),
    pages: repository<Page, NewPage, PageChanges>(ctx, 'page', pageSchema, (page) => page.parentId),
  };
}

/** Item fields and the store's own attributes: a key name may not be one of them. */
const RESERVED = new Set([
  ...Object.keys(articleSchema.shape),
  ...Object.keys(pageSchema.shape),
  'kind',
  'rev',
]);

/**
 * Merges the host's key names over the defaults, ignoring undefined entries,
 * and refuses names that would collide: a key named like an item field (`id`)
 * would overwrite the field and write keys outside the site's prefix.
 */
function keyNamesOf(overrides: Partial<KeyNames> | undefined): KeyNames {
  const names: KeyNames = { ...DEFAULT_KEY_NAMES };
  // Typed loosely: a host without exactOptionalPropertyTypes can pass `undefined`.
  const entries: [string, unknown][] = Object.entries(overrides ?? {});
  for (const [name, value] of entries) {
    if (typeof value === 'string' && name in names) names[name as keyof KeyNames] = value;
  }
  const attributes = [names.pk, names.sk, names.gsi1pk, names.gsi1sk];
  if (Object.values(names).some((name) => name === '')) {
    throw new RangeError('keyNames must not be empty');
  }
  if (new Set(attributes).size !== attributes.length) {
    throw new RangeError('keyNames pk, sk, gsi1pk and gsi1sk must all differ');
  }
  const clash = attributes.find((name) => RESERVED.has(name));
  if (clash !== undefined) {
    throw new RangeError(`keyNames may not use ${clash}: it is an item field or store attribute`);
  }
  return names;
}

/** `wrapNumbers` would return `rev` and numeric fields as NumberValue objects. */
function assertDefaultUnmarshalling(client: DynamoDBDocumentClient): void {
  // Read defensively: a wrapped or stubbed client may not expose its config.
  const { config } = client as {
    config?: { translateConfig?: { unmarshallOptions?: { wrapNumbers?: unknown } } };
  };
  if (config?.translateConfig?.unmarshallOptions?.wrapNumbers) {
    throw new RangeError('the document client must not set unmarshallOptions.wrapNumbers');
  }
}

interface Context {
  client: DynamoDBDocumentClient;
  table: string;
  prefix: string;
  names: KeyNames;
}

/** What the repository needs from a zod schema; kept structural so zod stays content-core's peer. */
interface Parser<T> {
  safeParse(
    value: unknown
  ): { success: true; data: T } | { success: false; error: { issues: Issue[] } };
}

type Item = Article | Page;

const MANAGED: readonly Managed[] = [...WORKFLOW_FIELDS, 'createdAt', 'updatedAt'];

type Repository<T, N, C> = ItemRepository<T, N, C> & {
  getBySlug(slug: string, parentId?: string): Promise<Stored<T> | undefined>;
};

function repository<T extends Item, N extends object, C extends object>(
  ctx: Context,
  kind: ItemKind,
  schema: Parser<T>,
  parentOf: (item: T) => string | undefined
): Repository<T, N, C> {
  const { client, table, prefix, names } = ctx;
  const internal = [names.pk, names.sk, names.gsi1pk, names.gsi1sk, 'kind', 'rev'];

  const keyOf = (key: Key) => ({ [names.pk]: key.pk, [names.sk]: key.sk });
  const claimKey = (item: T) => slugKey(prefix, kind, item.slug, parentOf(item));

  function record(item: T, rev: number): Record<string, unknown> {
    return {
      ...item,
      ...keyOf(itemKey(prefix, kind, item.id)),
      [names.gsi1pk]: statusPartition(prefix, kind, item.status),
      [names.gsi1sk]: statusSortKey(item),
      kind,
      rev,
    };
  }

  function claim(item: T): Record<string, unknown> {
    return { ...keyOf(claimKey(item)), kind: 'slug', id: item.id };
  }

  function stored(rec: Record<string, unknown>): Stored<T> {
    const item: Record<string, unknown> = { ...rec };
    for (const name of internal) Reflect.deleteProperty(item, name);
    return { item: item as T, rev: Number(rec['rev']) };
  }

  function parse(value: unknown): StoreResult<T> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'invalid',
        issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
      };
    }
    return { ok: true, value: compact(parsed.data) };
  }

  const notExists = {
    ConditionExpression: 'attribute_not_exists(#pk)',
    ExpressionAttributeNames: { '#pk': names.pk },
  };
  const revIs = (rev: number) => ({
    ConditionExpression: '#rev = :rev',
    ExpressionAttributeNames: { '#rev': 'rev' },
    ExpressionAttributeValues: { ':rev': rev },
  });
  const claimedBy = (id: string) => ({
    ConditionExpression: '#id = :id',
    ExpressionAttributeNames: { '#id': 'id' },
    ExpressionAttributeValues: { ':id': id },
  });

  async function get(id: string): Promise<Stored<T> | undefined> {
    const out = await client.send(
      new GetCommand({
        TableName: table,
        Key: keyOf(itemKey(prefix, kind, id)),
        ConsistentRead: true,
      })
    );
    return out.Item === undefined ? undefined : stored(out.Item);
  }

  /** Writes a new revision of an item whose slug claim stays put. */
  async function put(item: T, rev: number): Promise<StoreResult<Stored<T>>> {
    try {
      await client.send(
        new PutCommand({ TableName: table, Item: record(item, rev + 1), ...revIs(rev) })
      );
    } catch (error) {
      if (isConditionFailure(error)) return fail('conflict');
      throw error;
    }
    return { ok: true, value: { item, rev: rev + 1 } };
  }

  /** Reads the item and checks the caller's revision. */
  async function current(id: string, rev: number): Promise<StoreResult<Stored<T>>> {
    const found = await get(id);
    if (found === undefined) return fail('not_found');
    if (found.rev !== rev) return fail('conflict');
    return { ok: true, value: found };
  }

  return {
    async create(input, now) {
      const at = utc(now);
      const parsed = parse({
        ...input,
        status: 'draft',
        createdAt: at,
        updatedAt: at,
        scheduledFor: undefined,
        publishedAt: undefined,
      });
      if (!parsed.ok) return parsed;
      const item = parsed.value;
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              { Put: { TableName: table, Item: record(item, 1), ...notExists } },
              { Put: { TableName: table, Item: claim(item), ...notExists } },
            ],
          })
        );
      } catch (error) {
        const failed = cancelled(error);
        if (failed === undefined) throw error;
        if (failed === 'conflict') return fail('conflict');
        return fail(failed[0] ? 'exists' : 'slug_taken');
      }
      return { ok: true, value: { item, rev: 1 } };
    },

    get,

    async getBySlug(slug, parentId) {
      const out = await client.send(
        new GetCommand({
          TableName: table,
          Key: keyOf(slugKey(prefix, kind, slug, parentId)),
          ConsistentRead: true,
        })
      );
      const id: unknown = out.Item?.['id'];
      return typeof id === 'string' ? get(id) : undefined;
    },

    async update(id, rev, changes, now) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      const before = found.value.item;
      const merged: Record<string, unknown> = { ...before, ...changes, id };
      for (const field of MANAGED) {
        if (before[field] === undefined) Reflect.deleteProperty(merged, field);
        else merged[field] = before[field];
      }
      merged['updatedAt'] = utc(now);
      const parsed = parse(merged);
      if (!parsed.ok) return parsed;
      const item = parsed.value;

      const from = claimKey(before);
      const to = claimKey(item);
      if (from.pk === to.pk) return put(item, rev);
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              { Put: { TableName: table, Item: record(item, rev + 1), ...revIs(rev) } },
              { Delete: { TableName: table, Key: keyOf(from), ...claimedBy(id) } },
              { Put: { TableName: table, Item: claim(item), ...notExists } },
            ],
          })
        );
      } catch (error) {
        const failed = cancelled(error);
        if (failed === undefined) throw error;
        if (failed === 'conflict' || failed[0] === true || failed[1] === true) {
          return fail('conflict');
        }
        return fail('slug_taken');
      }
      return { ok: true, value: { item, rev: rev + 1 } };
    },

    async act(id, rev, action, actor, now) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      const before = found.value.item;
      const result = transition(workflowOf(before), action, actor, now);
      if (!result.ok) return fail(result.error);
      return put(withWorkflow(before, result.state, utc(now)), rev);
    },

    async remove(id, rev) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      try {
        await client.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: table,
                  Key: keyOf(itemKey(prefix, kind, id)),
                  ...revIs(rev),
                },
              },
              { Delete: { TableName: table, Key: keyOf(claimKey(found.value.item)) } },
            ],
          })
        );
      } catch (error) {
        if (cancelled(error) === undefined) throw error;
        return fail('conflict');
      }
      return { ok: true, value: null };
    },

    async list(status, options = {}) {
      const partition = statusPartition(prefix, kind, status);
      let start: Record<string, string> | undefined;
      if (options.cursor !== undefined) {
        start = decodeCursor(options.cursor, names, partition, `${prefix}#${kind}#`);
        if (start === undefined) throw new RangeError('cursor is not from this list');
      }
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          IndexName: names.gsi1,
          KeyConditionExpression: '#gpk = :gpk',
          ExpressionAttributeNames: { '#gpk': names.gsi1pk },
          ExpressionAttributeValues: { ':gpk': partition },
          ScanIndexForward: status === 'scheduled',
          Limit: limitOf(options.limit, 20),
          ExclusiveStartKey: start,
        })
      );
      const page: ListPage<T> = { items: (out.Items ?? []).map(stored) };
      if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
      return page;
    },

    async publishDue(now, options = {}) {
      const at = utc(now);
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          IndexName: names.gsi1,
          KeyConditionExpression: '#gpk = :gpk AND #gsk <= :due',
          ExpressionAttributeNames: { '#gpk': names.gsi1pk, '#gsk': names.gsi1sk },
          ExpressionAttributeValues: {
            ':gpk': statusPartition(prefix, kind, 'scheduled'),
            // Sort keys are `<time>#<id>`: this takes every id at or before now.
            ':due': `${at}#￿`,
          },
          ScanIndexForward: true,
          Limit: limitOf(options.limit, 100),
        })
      );
      const result: PublishDueResult = { published: [], failed: [] };
      for (const rec of out.Items ?? []) {
        const { item, rev } = stored(rec);
        const next = publishIfDue(workflowOf(item), at);
        if (next === null) continue;
        try {
          const written = await put(withWorkflow(item, next, at), rev);
          if (written.ok) result.published.push(item.id);
        } catch (error) {
          result.failed.push({ id: item.id, error });
        }
      }
      return result;
    },
  };
}

function workflowOf(item: Item): WorkflowState {
  const state: WorkflowState = { status: item.status, ownerId: item.ownerId };
  if (item.scheduledFor !== undefined) state.scheduledFor = item.scheduledFor;
  if (item.publishedAt !== undefined) state.publishedAt = item.publishedAt;
  return state;
}

/** The item with its workflow fields replaced: a field the state leaves out is removed. */
function withWorkflow<T extends Item>(item: T, state: WorkflowState, now: string): T {
  const next: Record<string, unknown> = { ...item };
  for (const field of WORKFLOW_FIELDS) Reflect.deleteProperty(next, field);
  return { ...next, ...compact(state), updatedAt: now } as T;
}

function utc(now: string): string {
  const at = toUtcTimestamp(now);
  if (at === undefined) {
    throw new RangeError(`now must be an ISO 8601 timestamp with an offset, got ${now}`);
  }
  return at;
}

function limitOf(limit: number | undefined, fallback: number): number {
  if (limit === undefined) return fallback;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('limit must be an integer from 1 to 100');
  }
  return limit;
}

function compact<T>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as object)) if (v !== undefined) out[key] = v;
  return out as T;
}

function fail(error: StoreError): { ok: false; error: StoreError } {
  return { ok: false, error };
}

function errorName(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'name' in error
    ? String(error.name)
    : undefined;
}

function isConditionFailure(error: unknown): boolean {
  return errorName(error) === 'ConditionalCheckFailedException';
}

/**
 * For a transaction cancelled by failed conditions: which of its writes failed.
 * `conflict` when a concurrent transaction on the same items cancelled it.
 * Undefined for any other error, which the caller rethrows.
 */
function cancelled(error: unknown): boolean[] | 'conflict' | undefined {
  if (errorName(error) !== 'TransactionCanceledException') return undefined;
  const reasons = (error as { CancellationReasons?: { Code?: string }[] }).CancellationReasons;
  if (reasons === undefined) return undefined;
  const codes = reasons.map((reason) => reason.Code);
  if (codes.includes('TransactionConflict')) return 'conflict';
  if (!codes.includes('ConditionalCheckFailed')) return undefined;
  return codes.map((code) => code === 'ConditionalCheckFailed');
}
