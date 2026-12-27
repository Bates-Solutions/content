import { DeleteCommand, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import type { DeleteCommandInput, DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  CONTENT_STATUSES,
  WORKFLOW_FIELDS,
  articleSchema,
  authorSchema,
  categorySchema,
  checkWorkflowState,
  pageSchema,
  redirectSchema,
  tagSchema,
  publishIfDue,
  toUtcTimestamp,
  transition,
} from '@bates-solutions/content-core';
import type {
  Actor,
  Article,
  ContentStatus,
  Fields,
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
import type { ItemKind, Key, KeyNames, TermKind } from './keys.js';
import {
  KEPT,
  historyDeletes,
  historyPage,
  keepOf,
  keptOf,
  snapshotSteps,
  versionAt,
} from './history.js';
import {
  WORKING,
  changesOf,
  liveAs,
  readWorking,
  storable,
  workingDelete,
  workingRecord,
} from './working.js';
import { mergedPage, statusesOf } from './lists.js';
import {
  REF_VERSION,
  listByAuthor,
  listByTerm,
  membershipSteps,
  reindexAuthorMemberships,
} from './memberships.js';
import { redirectRepository } from './redirects.js';
import type { RedirectRepository } from './redirects.js';
import {
  claimRecord,
  claimable,
  compact,
  fail,
  isConditionFailure,
  isWriteConflict,
  keyOf as keyFor,
  limitOf,
  live,
  newToken,
  REMOVED,
  parseWith,
  readClaim,
  revIs,
  sleep,
  storedOf,
  TOKEN,
  tokenOf,
  tombstone,
  transact,
  utc,
  vacant,
  withFields,
  withToken,
} from './shared.js';
import type { Context, Parser, Step } from './shared.js';
import { termRepositories } from './terms.js';
import type { AuthorRepository, CategoryRepository, TagRepository } from './terms.js';

/**
 * The schemas for the site's own `fields` on articles and pages: anything with
 * zod's `safeParse`, such as a zod 4 object schema. Each must parse to JSON.
 */
export interface FieldsSchemas<A extends Fields = Fields, P extends Fields = Fields> {
  article?: Parser<A> | undefined;
  page?: Parser<P> | undefined;
}

export interface ContentStoreConfig<A extends Fields = Fields, P extends Fields = Fields> {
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
  /**
   * Every origin the site answers on, such as `https://example.com` and
   * `https://www.example.com`. A redirect target that is a URL on one of them
   * is stored as its path, so loops through it are caught. Without it, every
   * absolute URL target is stored as it is.
   */
  siteOrigins?: readonly string[] | undefined;
  /**
   * The schemas the site's own `fields` must pass, checked on every create and
   * update; failures are `invalid` with paths under `fields`. Without one, an
   * article or page with `fields` is refused. Reads aren't checked: keep a
   * schema change backward compatible (new keys optional) or migrate the
   * stored items.
   */
  fields?: FieldsSchemas<A, P> | undefined;
  /**
   * Earlier versions of articles and pages. Every content change (`update`,
   * `restore`) keeps the version it replaces, and the last `keep` are kept
   * per item: 20 by default, at most 50, 0 for none. Workflow actions and
   * scheduled publishing change no content and keep nothing.
   */
  history?: { keep?: number | undefined } | undefined;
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
  /** A category's parent doesn't exist, or a category above it doesn't. */
  | 'parent_missing'
  /** A category would be its own ancestor. */
  | 'parent_cycle'
  /** A category, or one below it, would sit deeper than MAX_CATEGORY_DEPTH. */
  | 'too_deep'
  /** A category still has child categories, so it can't be removed. */
  | 'has_children'
  /** Articles still reference the term, so it can't be removed. */
  | 'in_use'
  /** A redirect points at its own path. */
  | 'self'
  /** Following a redirect leads back to its own path. */
  | 'loop'
  /** Following a redirect takes a request through more than MAX_REDIRECT_HOPS redirects. */
  | 'too_long'
  /**
   * A redirect and the checks it needs don't fit in one transaction. At
   * DynamoDB's limit of 100 items this doesn't happen: a put needs at most 8.
   */
  | 'too_many'
  | WorkflowError;

/** A term an article references. */
export interface TermRef {
  kind: TermKind;
  id: string;
}

export type StoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: StoreError }
  | { ok: false; error: 'invalid'; issues: Issue[] }
  /** The article references terms that don't exist: the ones whose checks failed. */
  | { ok: false; error: 'term_missing'; missing: TermRef[] };

type WorkflowField = (typeof WORKFLOW_FIELDS)[number];
/** Fields the store sets itself: the workflow fields and the audit times. */
type Managed = WorkflowField | 'createdAt' | 'updatedAt';

/** A new article: it starts as a draft owned by `ownerId`. */
export type NewArticle<F extends Fields = Fields> = Omit<Article<F>, Managed> & { ownerId: string };
/**
 * Content changes. `undefined` clears an optional field; workflow fields change
 * only through `act`. `fields` is replaced whole, not merged.
 */
export type ArticleChanges<F extends Fields = Fields> = Partial<Omit<Article<F>, Managed | 'id'>>;
export type NewPage<F extends Fields = Fields> = Omit<Page<F>, Managed> & { ownerId: string };
export type PageChanges<F extends Fields = Fields> = Partial<Omit<Page<F>, Managed | 'id'>>;

/**
 * An item found by slug. `moved` is true when the slug is one the item has
 * moved away from: the host redirects to the item's current URL.
 */
export type Resolved<T> = Stored<T> & { moved: boolean };

/**
 * How a lookup reads. Reads are strongly consistent by default, so a write is
 * seen at once. `consistent: false` reads eventually consistent, at half the
 * read cost: for public lookups whose answers are cached anyway, which may
 * miss a write made in the last second or so.
 */
export interface ReadOptions {
  consistent?: boolean | undefined;
}

export interface ListOptions {
  /** 1 to 100; default 20. */
  limit?: number | undefined;
  /** The `cursor` of the previous page. */
  cursor?: string | undefined;
}

/** Options for {@link ArticleRepository.listByAuthor}. */
export interface AuthorListOptions extends ListOptions {
  /** The statuses to list, merged newest first; default all of them. */
  statuses?: readonly ContentStatus[] | undefined;
}

/** What {@link ArticleRepository.reindexAuthorMemberships} did. */
export interface ReindexResult {
  /** Articles whose author memberships were rewritten. */
  updated: number;
  /** Ids of articles that changed on every try while it ran: run it again for them. */
  conflicts: string[];
}

export interface ListPage<T> {
  items: Stored<T>[];
  /** Present when there may be more: pass it back for the next page. */
  cursor?: string;
}

/**
 * Changes for an item, as `update` takes them, with `null` for a field to
 * clear: a working copy is stored, and stored values can't be `undefined`.
 */
export type WorkingChanges<C> = { [K in keyof C]?: Exclude<C[K], undefined> | null };

/** Tries at a working copy save that meets another write to the item. */
const SAVE_ATTEMPTS = 3;

/** Changes saved apart from an item until applied: see {@link ItemRepository.saveWorking}. */
export interface WorkingCopy<C> {
  changes: WorkingChanges<C>;
  /** The item's revision the changes were made from: applying needs the item still at it. */
  baseRev: number;
  savedAt: string;
  /** Who saved it, as the caller names them (an author id, say). */
  savedBy: string;
  /**
   * New on each save: `applyWorking` and `discardWorking` with it act on this
   * save and no newer one.
   */
  saveId: string;
}

/** One kept version of an item, without its body: `historyAt` reads it in full. */
export interface HistoryEntry {
  rev: number;
  updatedAt: string;
  title: string;
  slug: string;
  status: ContentStatus;
}

export interface HistoryPage {
  items: HistoryEntry[];
  cursor?: string;
}

export interface ItemRepository<T, N, C> {
  /** Writes a new draft and claims its slug, in one transaction. */
  create(input: N, now: string): Promise<StoreResult<Stored<T>>>;
  /**
   * For moving content in from another system: writes a complete item as
   * given, in any status, with its own `createdAt`, `updatedAt`, `publishedAt`
   * and `scheduledFor`, and claims its slug, in one transaction as `create`
   * does. Times are stored in UTC. The workflow fields must be a state the
   * workflow could reach by `now` (content-core's `checkWorkflowState`), or the
   * result is `invalid`: a `publishedAt` after `now` is refused, so import a
   * post still to come as `scheduled`. A `createdAt` or `updatedAt` after `now`
   * is `invalid` too. A `scheduled` item whose time has passed
   * is published by the next `publishDue`.
   *
   * An import never overwrites, and never brings back what was removed: an id
   * held by an item, or by one removed since, is `exists`. A re-run skips what
   * already landed, and leaves out what was deleted after it did.
   *
   * Not for everyday writes: it skips the workflow's role checks.
   */
  importItem(item: T, now: string): Promise<StoreResult<Stored<T>>>;
  /** Read by id, strongly consistent unless `options.consistent` is false. */
  get(id: string, options?: ReadOptions): Promise<Stored<T> | undefined>;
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
  /**
   * Removes the item and frees its slug. Whether a published item may go is
   * the caller's rule. Its id may be used again, and the new item's revisions
   * carry on from the removed one's, so a `rev` read before never matches it.
   */
  remove(id: string, rev: number): Promise<StoreResult<null>>;
  /**
   * The item's kept versions, newest first: one per content change, each the
   * item as it was before that change, up to the store's `history.keep`.
   * Bodies are left out. An item that doesn't exist has none.
   */
  history(id: string, options?: ListOptions): Promise<HistoryPage>;
  /** The item as it was at `rev`, if that version is kept. */
  historyAt(id: string, rev: number): Promise<Stored<T> | undefined>;
  /**
   * Writes the content of the version kept at `from` back over the item at
   * `rev`, as an `update` would: a new revision, with the same checks (slug,
   * terms, fields), keeping the version it replaces. Workflow fields, the
   * owner and `createdAt` stay as they are now. `not_found` when the item or
   * that version is gone.
   */
  restore(id: string, rev: number, from: number, now: string): Promise<StoreResult<Stored<T>>>;
  /**
   * The item's working copy, if it has one: changes saved apart from the item,
   * which stays as it is until they are applied. Strongly consistent.
   */
  getWorking(id: string): Promise<WorkingCopy<C> | undefined>;
  /**
   * Saves the item's working copy, replacing the one there: one per item,
   * shared by everyone editing it, and the newest save wins. `rev` is the
   * item's revision the changes were made from; a save is kept even when the
   * item has moved on since, so no work is lost, and applying it is then a
   * `conflict`. The changes aren't checked until applied. `not_found` when the
   * item isn't there. A save that meets another write to the item is retried a
   * few times; `conflict` if it still can't land, and saving again is safe.
   */
  saveWorking(
    id: string,
    rev: number,
    changes: WorkingChanges<C>,
    savedBy: string,
    now: string
  ): Promise<StoreResult<WorkingCopy<C>>>;
  /**
   * Drops the item's working copy, if there is one. With `saveId`, only that
   * save: `conflict` when a newer one has replaced it, which stays. A discard
   * that meets another write to the item is retried a few times, then `conflict`.
   */
  discardWorking(id: string, saveId?: string): Promise<StoreResult<null>>;
  /**
   * Applies the working copy to the item at `rev`, as an `update` with its
   * changes (the same checks, and the version it replaces kept), and drops the
   * copy, in one write. `conflict` when the item isn't at `rev`, the copy was
   * made from another revision, or a newer save of it landed meanwhile;
   * `not_found` when the item or its working copy isn't there. With `saveId`,
   * only that save is applied: `conflict` when another has replaced it, so a
   * client never applies changes it hasn't seen.
   */
  applyWorking(
    id: string,
    rev: number,
    now: string,
    saveId?: string
  ): Promise<StoreResult<Stored<T>>>;
  /**
   * One status's items from the index: newest first, except `scheduled`, which
   * lists the soonest first. Index reads are eventually consistent, so a write
   * may take a moment to show.
   *
   * Several statuses list as one, newest first by each item's own time
   * (`publishedAt`, `scheduledFor` or `updatedAt`), so scheduled items, being
   * in the future, come first. Each page reads every status's index up to
   * `limit`. The cursor of a list of several statuses works only with the
   * same statuses. Throws a RangeError for an empty list or an unknown status.
   */
  list(
    status: ContentStatus | readonly ContentStatus[],
    options?: ListOptions
  ): Promise<ListPage<T>>;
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

export interface ArticleRepository<F extends Fields = Fields> extends ItemRepository<
  Article<F>,
  NewArticle<F>,
  ArticleChanges<F>
> {
  /** The article that holds the slug now. */
  getBySlug(slug: string): Promise<Stored<Article<F>> | undefined>;
  /**
   * The article at the slug, now or before: an old slug gives the article with
   * `moved: true` while it is published, and undefined otherwise.
   * `options.consistent: false` reads eventually consistent (see {@link ReadOptions}).
   */
  resolveSlug(slug: string, options?: ReadOptions): Promise<Resolved<Article<F>> | undefined>;
  /**
   * A term's archive: the published articles that reference it, newest first
   * by `publishedAt`. Reads the index, which is eventually consistent, then
   * the articles themselves.
   */
  listByTerm(kind: TermKind, termId: string, options?: ListOptions): Promise<ListPage<Article<F>>>;
  /**
   * An author's articles in `options.statuses` (default all), merged newest
   * first like {@link ItemRepository.list} with several statuses. Reads the
   * index, which is eventually consistent, then the articles themselves.
   */
  listByAuthor(authorId: string, options?: AuthorListOptions): Promise<ListPage<Article<F>>>;
  /**
   * A one-off step after upgrading from content-dynamodb 0.6.7 or earlier:
   * indexes the authors of unpublished articles saved before authors were
   * indexed in every status, so they show in {@link listByAuthor}. Reads every
   * unpublished article, so run it once, not per request. Safe to run again.
   */
  reindexAuthorMemberships(): Promise<ReindexResult>;
}

export interface PageRepository<F extends Fields = Fields> extends ItemRepository<
  Page<F>,
  NewPage<F>,
  PageChanges<F>
> {
  /** A page's slug is unique among its siblings, so the parent is part of the lookup. */
  getBySlug(slug: string, parentId?: string): Promise<Stored<Page<F>> | undefined>;
  /**
   * The page at the slug under the parent, now or before: an old slug or
   * parent gives the page with `moved: true` while it is published, and
   * undefined otherwise. `options.consistent: false` reads eventually
   * consistent (see {@link ReadOptions}).
   */
  resolveSlug(
    slug: string,
    parentId?: string,
    options?: ReadOptions
  ): Promise<Resolved<Page<F>> | undefined>;
}

/** `A` and `P` are the types of articles' and pages' `fields`, from the schemas in the config. */
export interface ContentStore<A extends Fields = Fields, P extends Fields = Fields> {
  articles: ArticleRepository<A>;
  pages: PageRepository<P>;
  categories: CategoryRepository;
  tags: TagRepository;
  authors: AuthorRepository;
  redirects: RedirectRepository;
}

/**
 * Articles, pages, categories, tags, authors and path redirects for one site,
 * stored in the host's table under `prefix`.
 * The table needs the keys and index described by {@link KeyNames}.
 */
export function createContentStore<A extends Fields = Fields, P extends Fields = Fields>(
  config: ContentStoreConfig<A, P>
): ContentStore<A, P> {
  assertPrefix(config.prefix);
  assertDefaultUnmarshalling(config.client);
  const keep = keepOf(config.history?.keep);
  const ctx: Context = {
    client: config.client,
    table: config.tableName,
    prefix: config.prefix,
    names: keyNamesOf(config.keyNames),
  };
  return {
    articles: articleRepository<A>(ctx, keep, config.fields?.article),
    pages: repository<Page<P>, NewPage<P>, PageChanges<P>>(
      ctx,
      keep,
      'page',
      pageSchema as Parser<Page<P>>,
      config.fields?.page,
      (page) => page.parentId
    ),
    ...termRepositories(ctx),
    redirects: redirectRepository(ctx, config.siteOrigins),
  };
}

/**
 * Item fields and the store's own attributes: a key name may not be one of them.
 * terraform/content-table's key_names validation holds the same list; a test
 * keeps the two equal.
 */
export const RESERVED_KEY_NAMES: ReadonlySet<string> = new Set([
  ...Object.keys(articleSchema.shape),
  ...Object.keys(pageSchema.shape),
  ...Object.keys(categorySchema.shape),
  ...Object.keys(tagSchema.shape),
  ...Object.keys(authorSchema.shape),
  ...Object.keys(redirectSchema.shape),
  'kind',
  'rev',
  'version',
  'retired',
  'articleId',
  REF_VERSION,
  TOKEN,
  REMOVED,
  KEPT,
  WORKING,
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
  const clash = attributes.find((name) => RESERVED_KEY_NAMES.has(name));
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

type Item = Article | Page;

const MANAGED: readonly Managed[] = [...WORKFLOW_FIELDS, 'createdAt', 'updatedAt'];

/** The item times an import may carry in any offset; they are stored in UTC. */
const TIMES = ['createdAt', 'updatedAt', 'publishedAt', 'scheduledFor'] as const;

type Repository<T, N, C> = ItemRepository<T, N, C> & {
  getBySlug(slug: string, parentId?: string): Promise<Stored<T> | undefined>;
  resolveSlug(
    slug: string,
    parentId?: string,
    options?: ReadOptions
  ): Promise<Resolved<T> | undefined>;
};

function articleRepository<F extends Fields>(
  ctx: Context,
  keep: number,
  fields: Parser<F> | undefined
): ArticleRepository<F> {
  const { names } = ctx;
  const internal = [names.pk, names.sk, names.gsi1pk, names.gsi1sk, 'kind', 'rev', TOKEN, KEPT];
  const base = repository<Article<F>, NewArticle<F>, ArticleChanges<F>>(
    ctx,
    keep,
    'article',
    // The library schema types `fields` loosely; withFields checks them against F.
    articleSchema as Parser<Article<F>>,
    fields,
    () => undefined,
    (before, after) => membershipSteps(ctx, before, after)
  );
  return {
    ...base,
    resolveSlug: (slug, options) => base.resolveSlug(slug, undefined, options),
    listByTerm: (kind, termId, options = {}) =>
      listByTerm(
        ctx,
        kind,
        termId,
        options,
        (rec) => storedOf(rec, internal) as Stored<Article<F>>
      ),
    listByAuthor: (authorId, options = {}) =>
      listByAuthor(
        ctx,
        authorId,
        options.statuses ?? CONTENT_STATUSES,
        options,
        (rec) => storedOf(rec, internal) as Stored<Article<F>>
      ),
    reindexAuthorMemberships: () => reindexAuthorMemberships(ctx),
  };
}

function repository<T extends Item, N extends object, C extends object>(
  ctx: Context,
  /** Versions kept per item; 0 keeps none. */
  keep: number,
  kind: ItemKind,
  schema: Parser<T>,
  /** The host's schema for the item's `fields`. */
  fields: Parser<unknown> | undefined,
  parentOf: (item: T) => string | undefined,
  /** Writes that go with the item's own, such as an article's memberships; none for pages. */
  linked: (before: T | undefined, after: T | undefined) => Step[] = () => []
): Repository<T, N, C> {
  const { client, table, prefix, names } = ctx;
  const internal = [names.pk, names.sk, names.gsi1pk, names.gsi1sk, 'kind', 'rev', TOKEN, KEPT];

  const keyOf = (key: Key) => keyFor(names, key);
  const claimKey = (item: T) => slugKey(prefix, kind, item.slug, parentOf(item));

  function record(item: T, rev: number, meta: Meta): Record<string, unknown> {
    return {
      ...item,
      ...keyOf(itemKey(prefix, kind, item.id)),
      [names.gsi1pk]: statusPartition(prefix, kind, item.status),
      [names.gsi1sk]: statusSortKey(item),
      kind,
      rev,
      ...withToken(meta.token),
      ...(meta.kept.length === 0 ? {} : { [KEPT]: meta.kept }),
    };
  }

  /** What a record carries besides the item, to write again with it. */
  const metaOf = (rec: Record<string, unknown>): Meta => ({
    token: tokenOf(rec),
    kept: keptOf(rec),
  });

  const stored = (rec: Record<string, unknown>): Stored<T> => storedOf(rec, internal) as Stored<T>;
  const parse = (value: unknown): StoreResult<T> => {
    const parsed = parseWith(schema, value);
    return parsed.ok ? withFields(parsed.value, fields) : parsed;
  };

  /**
   * What is stored at the item's key, store attributes included: the item, its
   * tombstone or nothing. Strongly consistent unless `consistent` is false.
   */
  async function read(id: string, consistent = true): Promise<Record<string, unknown> | undefined> {
    const out = await client.send(
      new GetCommand({
        TableName: table,
        Key: keyOf(itemKey(prefix, kind, id)),
        ConsistentRead: consistent,
      })
    );
    return out.Item;
  }

  /** The item's record as stored, store attributes included; undefined once removed. */
  async function fetch(
    id: string,
    consistent = true
  ): Promise<Record<string, unknown> | undefined> {
    return live(await read(id, consistent));
  }

  async function get(id: string, options: ReadOptions = {}): Promise<Stored<T> | undefined> {
    const rec = await fetch(id, options.consistent !== false);
    return rec === undefined ? undefined : stored(rec);
  }

  /** Writes a new revision of an item whose slug claim stays put. */
  async function put(item: T, rev: number, meta: Meta): Promise<StoreResult<Stored<T>>> {
    try {
      await client.send(
        new PutCommand({ TableName: table, Item: record(item, rev + 1, meta), ...revIs(rev) })
      );
    } catch (error) {
      if (isConditionFailure(error) || isWriteConflict(error)) return fail('conflict');
      throw error;
    }
    return { ok: true, value: { item, rev: rev + 1 } };
  }

  /**
   * Writes a new revision, with `more` writes (a slug claim move) and the
   * linked writes in the same transaction; a lone Put when there are none.
   */
  async function save(
    before: T,
    item: T,
    rev: number,
    meta: Meta,
    more: Step[] = []
  ): Promise<StoreResult<Stored<T>>> {
    const steps = [...more, ...linked(before, item)];
    if (steps.length === 0) return put(item, rev, meta);
    const result = await transact(client, [
      {
        write: { Put: { TableName: table, Item: record(item, rev + 1, meta), ...revIs(rev) } },
        onFail: 'conflict',
      },
      ...steps,
    ]);
    return result.ok ? { ok: true, value: { item, rev: rev + 1 } } : result;
  }

  /**
   * A content change: `base` (the item with the caller's changes, or a kept
   * version) over the item read at `rev`, with the workflow fields, owner and
   * `createdAt` kept as they are. Keeps the version it replaces.
   */
  async function rewrite(
    found: Stored<T> & Meta,
    base: Record<string, unknown>,
    now: string,
    /** More writes for the same transaction, such as dropping the working copy. */
    extra: Step[] = []
  ): Promise<StoreResult<Stored<T>>> {
    const { item: before, rev, token } = found;
    const { id } = before;
    const merged: Record<string, unknown> = { ...base, id };
    for (const field of MANAGED) {
      if (before[field] === undefined) Reflect.deleteProperty(merged, field);
      else merged[field] = before[field];
    }
    merged['updatedAt'] = utc(now);
    const parsed = parse(merged);
    if (!parsed.ok) return parsed;
    const item = parsed.value;
    const history = snapshotSteps(ctx, kind, keep, before, rev, token, found.kept);
    const meta: Meta = { token, kept: history.kept };

    const from = claimKey(before);
    const to = claimKey(item);
    if (from.pk === to.pk) return save(before, item, rev, meta, [...history.steps, ...extra]);
    // The old claim stays, retired, so the old slug redirects to the item. The
    // revision check covers it: at rev, it is this item's live claim.
    return save(before, item, rev, meta, [
      {
        write: { Put: { TableName: table, Item: claimRecord(names, from, id, token, true) } },
        onFail: 'conflict',
      },
      {
        write: {
          Put: { TableName: table, Item: claimRecord(names, to, id, token), ...claimable(names) },
        },
        onFail: 'slug_taken',
      },
      ...history.steps,
      ...extra,
    ]);
  }

  /** Reads the item and checks the caller's revision; also gives its incarnation. */
  async function current(id: string, rev: number): Promise<StoreResult<Stored<T> & Meta>> {
    const rec = await fetch(id);
    if (rec === undefined) return fail('not_found');
    const found = stored(rec);
    if (found.rev !== rev) return fail('conflict');
    return { ok: true, value: { ...found, ...metaOf(rec) } };
  }

  /**
   * Writes a new item and claims its slug, in one transaction. `reuse` lets a
   * removed item's id be taken again, as `create` does; an import doesn't.
   */
  async function insert(item: T, reuse: boolean): Promise<StoreResult<Stored<T>>> {
    const prior = await read(item.id);
    if ((reuse ? live(prior) : prior) !== undefined) return fail('exists');
    // An id used before carries on from the removed item's revisions.
    const { condition, rev } = vacant(names, prior);
    const token = newToken();
    const result = await transact(client, [
      {
        write: {
          Put: { TableName: table, Item: record(item, rev, { token, kept: [] }), ...condition },
        },
        onFail: 'exists',
      },
      {
        write: {
          Put: {
            TableName: table,
            Item: claimRecord(names, claimKey(item), item.id, token),
            ...claimable(names),
          },
        },
        onFail: 'slug_taken',
      },
      ...linked(undefined, item),
    ]);
    return result.ok ? { ok: true, value: { item, rev } } : result;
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
      return parsed.ok ? insert(parsed.value, true) : parsed;
    },

    async importItem(input, now) {
      const at = utc(now);
      // Stored times are UTC, as the store's own writes are, so they sort as text.
      const times: Record<string, unknown> = {};
      for (const field of TIMES) {
        const value: unknown = (input as Record<string, unknown> | null)?.[field];
        const at = typeof value === 'string' ? toUtcTimestamp(value) : undefined;
        if (at !== undefined) times[field] = at;
      }
      const parsed = parse({ ...input, ...times });
      if (!parsed.ok) return parsed;
      const item = parsed.value;
      // Audit times after now would show in sitemaps and article metadata as edits to come.
      const issues: Issue[] = [
        ...(['createdAt', 'updatedAt'] as const)
          .filter((field) => item[field] > at)
          .map((field) => ({ path: [field], message: `${field} can't be after now` })),
        ...checkWorkflowState(workflowOf(item), at),
      ];
      if (issues.length > 0) return { ok: false, error: 'invalid', issues };
      return insert(item, false);
    },

    get,

    async getBySlug(slug, parentId) {
      const claim = await readClaim(ctx, slugKey(prefix, kind, slug, parentId));
      return claim === undefined || claim.retired ? undefined : get(claim.id);
    },

    async resolveSlug(slug, parentId, options = {}) {
      const consistent = options.consistent !== false;
      const key = slugKey(prefix, kind, slug, parentId);
      const claim = await readClaim(ctx, key, consistent);
      if (claim === undefined) return undefined;
      // Read apart, eventually consistent reads can pair a claim with an older
      // or newer item. The item's own slug must then agree with the claim: a
      // live claim is the item's current one, a retired claim one it has left.
      const rec = await fetch(claim.id, consistent);
      if (rec === undefined) return undefined;
      const found = stored(rec);
      if (!claim.retired)
        return claimKey(found.item).pk === key.pk ? { ...found, moved: false } : undefined;
      // A retired claim left by a removed item doesn't lead to a later one with its id,
      // and a redirect never leads to an item the public can't see. An item read from
      // before the move still holds this slug, and would redirect to itself.
      if (
        tokenOf(rec) !== claim.token ||
        found.item.status !== 'published' ||
        claimKey(found.item).pk === key.pk
      ) {
        return undefined;
      }
      return { ...found, moved: true };
    },

    async update(id, rev, changes, now) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      return rewrite(found.value, { ...found.value.item, ...changes }, now);
    },

    async history(id, options = {}) {
      const rec = live(await read(id));
      return rec === undefined ? { items: [] } : historyPage(ctx, kind, id, tokenOf(rec), options);
    },

    async historyAt(id, rev) {
      const rec = live(await read(id));
      if (rec === undefined) return undefined;
      return (await versionAt(ctx, kind, id, rev, tokenOf(rec))) as Stored<T> | undefined;
    },

    async restore(id, rev, from, now) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      const version = await versionAt(ctx, kind, id, from, found.value.token);
      if (version === undefined) return fail('not_found');
      return rewrite(found.value, version.item as Record<string, unknown>, now);
    },

    async getWorking(id) {
      const rec = await fetch(id);
      if (rec === undefined) return undefined;
      return readWorking(ctx, kind, id, tokenOf(rec));
    },

    async saveWorking(id, rev, changes, savedBy, now) {
      const rec = await fetch(id);
      if (rec === undefined) return fail('not_found');
      const token = tokenOf(rec);
      const copy: WorkingCopy<C> = {
        changes: storable(changes) as WorkingChanges<C>,
        baseRev: rev,
        savedAt: utc(now),
        savedBy,
        saveId: crypto.randomUUID(),
      };
      // Checked against the item in the same write, so a copy never outlives a remove.
      const steps: Step[] = [
        {
          write: {
            ConditionCheck: {
              TableName: table,
              Key: keyOf(itemKey(prefix, kind, id)),
              ...liveAs(names, token),
            },
          },
          onFail: 'not_found',
        },
        {
          write: {
            Put: { TableName: table, Item: workingRecord(ctx, kind, id, copy, token) },
          },
          onFail: 'conflict',
        },
      ];
      // A save carries no condition of its own, so `conflict` is only a write to the
      // item in flight (an edit, an action): wait it out, as the newest save wins anyway.
      for (let attempt = 1; ; attempt += 1) {
        const written = await transact(client, steps);
        if (written.ok) return { ok: true, value: copy };
        if (written.error !== 'conflict' || attempt === SAVE_ATTEMPTS) return written;
        await sleep(25 * 2 ** attempt);
      }
    },

    async discardWorking(id, saveId) {
      const { Delete } = workingDelete(ctx, kind, id, saveId, true).write;
      for (let attempt = 1; ; attempt += 1) {
        try {
          await client.send(new DeleteCommand(Delete as DeleteCommandInput));
          return { ok: true, value: null };
        } catch (error) {
          if (isConditionFailure(error)) return fail('conflict');
          if (!isWriteConflict(error)) throw error;
          // A save or apply in flight: wait it out, as saves do.
          if (attempt === SAVE_ATTEMPTS) return fail('conflict');
          await sleep(25 * 2 ** attempt);
        }
      }
    },

    async applyWorking(id, rev, now, saveId) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      const read = await readWorking(ctx, kind, id, found.value.token);
      if (read === undefined) return fail('not_found');
      if (read.baseRev !== rev) return fail('conflict');
      if (saveId !== undefined && read.saveId !== saveId) return fail('conflict');
      const changes = changesOf(read.changes);
      return rewrite(found.value, { ...found.value.item, ...changes }, now, [
        workingDelete(ctx, kind, id, read.saveId),
      ]);
    },

    async act(id, rev, action, actor, now) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      const { item: before } = found.value;
      const result = transition(workflowOf(before), action, actor, now);
      if (!result.ok) return fail(result.error);
      return save(before, withWorkflow(before, result.state, utc(now)), rev, found.value);
    },

    async remove(id, rev) {
      const found = await current(id, rev);
      if (!found.ok) return found;
      return transact(client, [
        {
          // A tombstone, not a delete, so the id's revisions are never handed out again.
          write: {
            Put: {
              TableName: table,
              Item: tombstone(names, itemKey(prefix, kind, id), kind, rev),
              ...revIs(rev),
            },
          },
          onFail: 'conflict',
        },
        {
          write: { Delete: { TableName: table, Key: keyOf(claimKey(found.value.item)) } },
          onFail: 'conflict',
        },
        ...linked(found.value.item, undefined),
        ...historyDeletes(ctx, kind, id, found.value.kept),
        workingDelete(ctx, kind, id),
      ]);
    },

    async list(status, options = {}) {
      if (typeof status !== 'string') {
        const statuses = statusesOf(status);
        const { records, cursor } = await mergedPage(
          ctx,
          statuses.map((s) => ({ status: s, partition: statusPartition(prefix, kind, s) })),
          options,
          (source, key) =>
            key[names.gsi1pk] === source.partition &&
            key[names.sk] === 'item' &&
            key[names.pk]?.startsWith(`${prefix}#${kind}#`) === true
        );
        const page: ListPage<T> = { items: records.map(({ rec }) => stored(rec)) };
        if (cursor !== undefined) page.cursor = cursor;
        return page;
      }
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
          const written = await save(item, withWorkflow(item, next, at), rev, metaOf(rec));
          if (written.ok) result.published.push(item.id);
        } catch (error) {
          result.failed.push({ id: item.id, error });
        }
      }
      return result;
    },
  };
}

/** A record's incarnation and kept revs: what every write of the item carries on. */
interface Meta {
  token: string | undefined;
  kept: readonly number[];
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
