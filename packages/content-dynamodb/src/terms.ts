import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import {
  MAX_CATEGORY_DEPTH,
  authorSchema,
  categorySchema,
  checkCategoryParent,
  tagSchema,
} from '@bates-solutions/content-core';
import type { Author, Category, Tag } from '@bates-solutions/content-core';
import {
  childKey,
  childrenPartition,
  membershipPartition,
  decodeCursor,
  decodeTableCursor,
  encodeCursor,
  itemKey,
  nameSortKey,
  slugKey,
  termPartition,
  treeKey,
} from './keys.js';
import type { Key, TermKind } from './keys.js';
import { REF_VERSION } from './memberships.js';
import {
  claimRecord,
  claimable,
  fail,
  isConditionFailure,
  isWriteConflict,
  keyOf as keyFor,
  limitOf,
  live,
  newToken,
  parseWith,
  readClaim,
  revIs,
  storedOf,
  TOKEN,
  tokenOf,
  tombstone,
  transact,
  vacant,
  withToken,
} from './shared.js';
import type { Context, Parser, Step } from './shared.js';
import type { ListOptions, ListPage, Resolved, StoreError, StoreResult, Stored } from './store.js';

/** Changes to a category. `undefined` clears an optional field: `parentId: undefined` moves it to the top. */
export type CategoryChanges = Partial<Omit<Category, 'id'>>;
/** Changes to a tag. `undefined` clears an optional field. */
export type TagChanges = Partial<Omit<Tag, 'id'>>;
/** Changes to an author. `undefined` clears an optional field. */
export type AuthorChanges = Partial<Omit<Author, 'id'>>;

/**
 * Categories, tags and authors. Slugs are unique per kind across the site.
 * Terms have no workflow: a term exists or it doesn't.
 */
export interface TermRepository<T, C> {
  /** Writes a new term and claims its slug, in one transaction. */
  create(input: T): Promise<StoreResult<Stored<T>>>;
  /** Strongly consistent read by id. */
  get(id: string): Promise<Stored<T> | undefined>;
  /** The term that holds the slug now. */
  getBySlug(slug: string): Promise<Stored<T> | undefined>;
  /** The term at the slug, now or before: an old slug gives the term with `moved: true`. */
  resolveSlug(slug: string): Promise<Resolved<T> | undefined>;
  /**
   * Changes fields. A slug change claims the new slug and keeps the old one as
   * a retired claim, so it redirects to the term.
   */
  update(id: string, rev: number, changes: C): Promise<StoreResult<Stored<T>>>;
  /**
   * Removes the term and frees its slug. Refuses a term that articles still
   * reference (`in_use`); an article that adds the term while the remove is
   * under way makes it a `conflict`. Its id may be used again, and the new
   * term's revisions carry on from the removed one's.
   */
  remove(id: string, rev: number): Promise<StoreResult<null>>;
  /**
   * Every term of the kind from the index, by name (case ignored), then id.
   * Index reads are eventually consistent, so a write may take a moment to show.
   */
  list(options?: ListOptions): Promise<ListPage<T>>;
}

/**
 * Categories form a tree. `create` and `update` refuse a parent that is
 * missing (`parent_missing`), that would make a category its own ancestor
 * (`parent_cycle`), or that would put the category or its subtree deeper than
 * MAX_CATEGORY_DEPTH (`too_deep`). `remove` refuses a category that still has
 * children (`has_children`).
 */
export interface CategoryRepository extends TermRepository<Category, CategoryChanges> {
  /**
   * A category's children by name (case ignored), then id; no parent lists the
   * top-level categories. A strongly consistent read of the base table.
   */
  children(parentId: string | undefined, options?: ListOptions): Promise<ListPage<Category>>;
}

export type TagRepository = TermRepository<Tag, TagChanges>;
export type AuthorRepository = TermRepository<Author, AuthorChanges>;

export function termRepositories(ctx: Context): {
  categories: CategoryRepository;
  tags: TagRepository;
  authors: AuthorRepository;
} {
  return {
    categories: categoryRepository(ctx),
    tags: termRepository<Tag, TagChanges>(ctx, 'tag', tagSchema),
    authors: termRepository<Author, AuthorChanges>(ctx, 'author', authorSchema),
  };
}

type Term = Category | Tag | Author;

/**
 * What categories add to a term's writes: the writes to put in its
 * transaction, or an error that stops it. `begin` reads the tree version
 * before anything the checks depend on is read.
 */
interface TreeWrites {
  begin(): Promise<number>;
  create(item: Category, rev: number, version: number): Promise<Step[] | StoreError>;
  update(
    before: Category,
    item: Category,
    rev: number,
    version: number
  ): Promise<Step[] | StoreError>;
  remove(item: Category, version: number): Promise<Step[] | StoreError>;
}

function termRepository<T extends Term, C extends object>(
  ctx: Context,
  kind: TermKind,
  schema: Parser<T>,
  writes?: TreeWrites
): TermRepository<T, C> {
  const { client, table, prefix, names } = ctx;
  const internal = [
    names.pk,
    names.sk,
    names.gsi1pk,
    names.gsi1sk,
    'kind',
    'rev',
    REF_VERSION,
    TOKEN,
  ];
  const keyOf = (key: Key) => keyFor(names, key);
  const claimKey = (item: T) => slugKey(prefix, kind, item.slug);

  function record(item: T, rev: number, token: string | undefined): Record<string, unknown> {
    return {
      ...item,
      ...keyOf(itemKey(prefix, kind, item.id)),
      [names.gsi1pk]: termPartition(prefix, kind),
      [names.gsi1sk]: nameSortKey(item.name, item.id),
      kind,
      rev,
      ...withToken(token),
    };
  }

  const stored = (rec: Record<string, unknown>): Stored<T> => storedOf(rec, internal) as Stored<T>;

  /** What is stored at the term's key, store attributes included: the term, its tombstone or nothing. */
  async function read(id: string): Promise<Record<string, unknown> | undefined> {
    const out = await client.send(
      new GetCommand({
        TableName: table,
        Key: keyOf(itemKey(prefix, kind, id)),
        ConsistentRead: true,
      })
    );
    return out.Item;
  }

  /** The term's record as stored, store attributes included; undefined once removed. */
  async function fetch(id: string): Promise<Record<string, unknown> | undefined> {
    return live(await read(id));
  }

  async function get(id: string): Promise<Stored<T> | undefined> {
    const rec = await fetch(id);
    return rec === undefined ? undefined : stored(rec);
  }

  /** Whether any article references the term: a consistent read of its memberships. */
  async function inUse(id: string): Promise<boolean> {
    const out = await client.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: '#pk = :pk',
        ExpressionAttributeNames: { '#pk': names.pk },
        ExpressionAttributeValues: { ':pk': membershipPartition(prefix, kind, id) },
        ConsistentRead: true,
        Limit: 1,
      })
    );
    return (out.Items ?? []).length > 0;
  }

  return {
    async create(input) {
      const parsed = parseWith(schema, input);
      if (!parsed.ok) return parsed;
      const item = parsed.value;
      const version = await writes?.begin();
      // A taken id is reported as such, not as whatever a parent check would say.
      const prior = await read(item.id);
      if (live(prior) !== undefined) return fail('exists');
      // An id used before carries on from the removed term's revisions.
      const { condition, rev } = vacant(names, prior);
      const extra = writes === undefined ? [] : await writes.create(item, rev, version ?? 0);
      if (typeof extra === 'string') return fail(extra);
      const token = newToken();
      const result = await transact(client, [
        {
          write: { Put: { TableName: table, Item: record(item, rev, token), ...condition } },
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
        ...extra,
      ]);
      return result.ok ? { ok: true, value: { item, rev } } : result;
    },

    get,

    async getBySlug(slug) {
      const claim = await readClaim(ctx, slugKey(prefix, kind, slug));
      return claim === undefined || claim.retired ? undefined : get(claim.id);
    },

    async resolveSlug(slug) {
      const key = slugKey(prefix, kind, slug);
      const claim = await readClaim(ctx, key);
      if (claim === undefined) return undefined;
      const rec = await fetch(claim.id);
      if (rec === undefined) return undefined;
      const found = stored(rec);
      if (!claim.retired)
        return claimKey(found.item).pk === key.pk ? { ...found, moved: false } : undefined;
      // A retired claim left by a removed term doesn't lead to a later one with its id.
      return tokenOf(rec) === claim.token ? { ...found, moved: true } : undefined;
    },

    async update(id, rev, changes) {
      // Read before the item, so a structural change after the tree check is caught.
      const version = await writes?.begin();
      const rec = await fetch(id);
      if (rec === undefined) return fail('not_found');
      const found = stored(rec);
      if (found.rev !== rev) return fail('conflict');
      const before = found.item;
      const token = tokenOf(rec);
      const parsed = parseWith(schema, { ...before, ...changes, id });
      if (!parsed.ok) return parsed;
      const item = parsed.value;

      const steps: Step[] = [
        {
          write: { Put: { TableName: table, Item: record(item, rev + 1, token), ...revIs(rev) } },
          onFail: 'conflict',
        },
      ];
      const from = claimKey(before);
      const to = claimKey(item);
      if (from.pk !== to.pk) {
        steps.push(
          {
            // Retired, so the old slug redirects. The revision check covers the
            // old claim: at rev, it is this term's.
            write: { Put: { TableName: table, Item: claimRecord(names, from, id, token, true) } },
            onFail: 'conflict',
          },
          {
            write: {
              Put: {
                TableName: table,
                Item: claimRecord(names, to, id, token),
                ...claimable(names),
              },
            },
            onFail: 'slug_taken',
          }
        );
      }
      if (writes !== undefined) {
        const extra = await writes.update(before, item, rev, version ?? 0);
        if (typeof extra === 'string') return fail(extra);
        steps.push(...extra);
      }

      if (steps.length === 1) {
        try {
          await client.send(
            new PutCommand({ TableName: table, Item: record(item, rev + 1, token), ...revIs(rev) })
          );
        } catch (error) {
          // An article write in flight checks this term: report it as any other race.
          if (isConditionFailure(error) || isWriteConflict(error)) return fail('conflict');
          throw error;
        }
      } else {
        const result = await transact(client, steps);
        if (!result.ok) return result;
      }
      return { ok: true, value: { item, rev: rev + 1 } };
    },

    async remove(id, rev) {
      const version = await writes?.begin();
      const rec = await fetch(id);
      if (rec === undefined) return fail('not_found');
      const found = stored(rec);
      if (found.rev !== rev) return fail('conflict');
      // Read after the term, so a reference added since moves its ref version on.
      if (await inUse(id)) return fail('in_use');
      const extra = writes === undefined ? [] : await writes.remove(found.item, version ?? 0);
      if (typeof extra === 'string') return fail(extra);
      const refs = rec[REF_VERSION];
      return transact(client, [
        {
          // A tombstone, not a delete, so the id's revisions are never handed out again.
          write: {
            Put: {
              TableName: table,
              Item: tombstone(names, itemKey(prefix, kind, id), kind, rev),
              ConditionExpression:
                refs === undefined
                  ? '#rev = :rev AND attribute_not_exists(#refs)'
                  : '#rev = :rev AND #refs = :refs',
              ExpressionAttributeNames: { '#rev': 'rev', '#refs': REF_VERSION },
              ExpressionAttributeValues:
                refs === undefined ? { ':rev': rev } : { ':rev': rev, ':refs': refs },
            },
          },
          onFail: 'conflict',
        },
        {
          write: { Delete: { TableName: table, Key: keyOf(claimKey(found.item)) } },
          onFail: 'conflict',
        },
        ...extra,
      ]);
    },

    async list(options = {}) {
      const partition = termPartition(prefix, kind);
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
          ScanIndexForward: true,
          Limit: limitOf(options.limit, 20),
          ExclusiveStartKey: start,
        })
      );
      const page: ListPage<T> = { items: (out.Items ?? []).map(stored) };
      if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
      return page;
    },
  };
}

function categoryRepository(ctx: Context): CategoryRepository {
  const { client, table, prefix, names } = ctx;
  const internal = [names.pk, names.sk, 'kind', 'rev'];
  const keyOf = (key: Key) => keyFor(names, key);

  /** A copy of the category in its parent's children partition, kept in step by every write. */
  function childEntry(item: Category, rev: number): Record<string, unknown> {
    return { ...item, ...keyOf(childKey(prefix, item)), kind: 'child', rev };
  }

  async function lookup(id: string): Promise<Category | undefined> {
    const out = await client.send(
      new GetCommand({
        TableName: table,
        Key: keyOf(itemKey(prefix, 'category', id)),
        ConsistentRead: true,
      })
    );
    return live(out.Item) as Category | undefined;
  }

  /** Up to `limit` children's ids, read consistently; every one when no limit. */
  async function childIds(parentId: string, limit?: number): Promise<string[]> {
    const ids: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const out = await client.send(
        new QueryCommand({
          TableName: table,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': names.pk, '#id': 'id' },
          ExpressionAttributeValues: { ':pk': childrenPartition(prefix, parentId) },
          ProjectionExpression: '#id',
          ConsistentRead: true,
          Limit: limit,
          ExclusiveStartKey: start,
        })
      );
      for (const rec of out.Items ?? []) ids.push(String(rec['id']));
      start = out.LastEvaluatedKey;
    } while (start !== undefined && (limit === undefined || ids.length < limit));
    return ids;
  }

  /**
   * Levels in the subtree under `id`, the category included: 1 for a leaf.
   * Stops counting past MAX_CATEGORY_DEPTH, which is already too deep.
   */
  async function height(id: string): Promise<number> {
    let level = [id];
    for (let levels = 1; levels <= MAX_CATEGORY_DEPTH; levels += 1) {
      const next: string[] = [];
      for (const parentId of level) next.push(...(await childIds(parentId)));
      if (next.length === 0) return levels;
      level = next;
    }
    return MAX_CATEGORY_DEPTH + 1;
  }

  async function checkParent(
    id: string,
    parentId: string | undefined,
    subtreeHeight: number
  ): Promise<StoreError | undefined> {
    switch (await checkCategoryParent(lookup, id, parentId, subtreeHeight)) {
      case 'ok':
        return undefined;
      case 'self':
      case 'cycle':
        return 'parent_cycle';
      case 'missing_parent':
        return 'parent_missing';
      case 'too_deep':
        return 'too_deep';
    }
  }

  /** Moves the tree version on, conditioned on the version read before the checks. */
  function bumpTree(version: number): Step {
    return {
      write: {
        Update: {
          TableName: table,
          Key: keyOf(treeKey(prefix)),
          UpdateExpression: 'SET #v = :next',
          ExpressionAttributeNames: { '#v': 'version' },
          ...(version === 0
            ? {
                ConditionExpression: 'attribute_not_exists(#v)',
                ExpressionAttributeValues: { ':next': 1 },
              }
            : {
                ConditionExpression: '#v = :v',
                ExpressionAttributeValues: { ':v': version, ':next': version + 1 },
              }),
        },
      },
      onFail: 'conflict',
    };
  }

  const writes: TreeWrites = {
    async begin() {
      const out = await client.send(
        new GetCommand({ TableName: table, Key: keyOf(treeKey(prefix)), ConsistentRead: true })
      );
      return Number(out.Item?.['version'] ?? 0);
    },

    async create(item, rev, version) {
      const steps: Step[] = [
        { write: { Put: { TableName: table, Item: childEntry(item, rev) } }, onFail: 'conflict' },
      ];
      // A new top-level category changes no one else's place in the tree.
      if (item.parentId === undefined) return steps;
      const problem = await checkParent(item.id, item.parentId, 1);
      return problem ?? [...steps, bumpTree(version)];
    },

    async update(before, item, rev, version) {
      const from = childKey(prefix, before);
      const to = childKey(prefix, item);
      const steps: Step[] = [];
      if (from.pk !== to.pk || from.sk !== to.sk) {
        steps.push({
          write: { Delete: { TableName: table, Key: keyOf(from) } },
          onFail: 'conflict',
        });
      }
      steps.push({
        write: { Put: { TableName: table, Item: childEntry(item, rev + 1) } },
        onFail: 'conflict',
      });
      if (before.parentId === item.parentId) {
        // A rename moves the child entry. Queries are read-committed, so a
        // children read could see the delete without the put: a remove's
        // has_children check or a move's height would miss the category. The
        // version write makes those overlapping writes conflict instead.
        return from.pk === to.pk && from.sk === to.sk ? steps : [...steps, bumpTree(version)];
      }
      const problem = await checkParent(item.id, item.parentId, await height(item.id));
      return problem ?? [...steps, bumpTree(version)];
    },

    async remove(item, version) {
      if ((await childIds(item.id, 1)).length > 0) return 'has_children';
      return [
        {
          write: { Delete: { TableName: table, Key: keyOf(childKey(prefix, item)) } },
          onFail: 'conflict',
        },
        bumpTree(version),
      ];
    },
  };

  return {
    ...termRepository<Category, CategoryChanges>(ctx, 'category', categorySchema, writes),

    async children(parentId, options = {}) {
      const partition = childrenPartition(prefix, parentId);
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
      const page: ListPage<Category> = {
        items: (out.Items ?? []).map((rec) => storedOf(rec, internal) as Stored<Category>),
      };
      if (out.LastEvaluatedKey !== undefined) page.cursor = encodeCursor(out.LastEvaluatedKey);
      return page;
    },
  };
}
