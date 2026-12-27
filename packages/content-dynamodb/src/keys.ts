import { createHash } from 'node:crypto';
import { toUtcTimestamp } from '@bates-solutions/content-core';
import type { ContentStatus } from '@bates-solutions/content-core';

/**
 * Attribute and index names in the host's table. The library needs a string
 * partition and sort key, and one global secondary index with a string
 * partition and sort key that projects ALL attributes. Hosts with other names
 * (say `PK` and `SK`) pass them here.
 */
export interface KeyNames {
  pk: string;
  sk: string;
  gsi1pk: string;
  gsi1sk: string;
  /** The index name. */
  gsi1: string;
}

export const DEFAULT_KEY_NAMES: KeyNames = {
  pk: 'pk',
  sk: 'sk',
  gsi1pk: 'gsi1pk',
  gsi1sk: 'gsi1sk',
  gsi1: 'gsi1',
};

/** The content items this package stores. */
export type ItemKind = 'article' | 'page';

/** The taxonomy terms this package stores. */
export type TermKind = 'category' | 'tag' | 'author';

/** Letters, digits and `_ . : -`: no `#`, so one prefix can never read into another. */
const PREFIX = /^[A-Za-z0-9_.:-]{1,64}$/;

export function assertPrefix(prefix: string): void {
  if (!PREFIX.test(prefix)) {
    throw new RangeError(
      'prefix must be 1 to 64 letters, digits or _ . : - (no #), so sites cannot overlap'
    );
  }
}

/**
 * Key parts are URI-encoded, so an id or slug holding `#` cannot forge another
 * item's key. Ids and slugs that need no encoding (most) read as they are.
 */
function part(value: string): string {
  return encodeURIComponent(value);
}

export interface Key {
  pk: string;
  sk: string;
}

/** The item itself: `<prefix>#<kind>#<id>`, sort key `item`. */
export function itemKey(prefix: string, kind: ItemKind | TermKind, id: string): Key {
  return { pk: `${prefix}#${kind}#${part(id)}`, sk: 'item' };
}

/** An article's or page's kept versions: `<prefix>#history#<kind>#<id>`. */
export function historyPartition(prefix: string, kind: ItemKind, id: string): string {
  return `${prefix}#history#${kind}#${part(id)}`;
}

/** An article's or page's working copy: `<prefix>#working#<kind>#<id>`, sort key `working`. */
export function workingKey(prefix: string, kind: ItemKind, id: string): Key {
  return { pk: `${prefix}#working#${kind}#${part(id)}`, sk: 'working' };
}

/**
 * The item as it was at `rev`. The sort key is the revision padded to 16
 * digits (past `Number.MAX_SAFE_INTEGER`), so versions sort in order as text.
 */
export function historyKey(prefix: string, kind: ItemKind, id: string, rev: number): Key {
  return { pk: historyPartition(prefix, kind, id), sk: String(rev).padStart(16, '0') };
}

/**
 * The claim that makes a slug unique: one item per key, written in the same
 * transaction as the item. Articles share one slug space, as does each kind of
 * term; a page's slug is unique among its siblings, so the parent is part of
 * the key.
 */
export function slugKey(
  prefix: string,
  kind: ItemKind | TermKind,
  slug: string,
  parentId?: string
): Key {
  const scope = kind === 'page' ? `${part(parentId ?? '')}#` : '';
  return { pk: `${prefix}#slug#${kind}#${scope}${part(slug)}`, sk: 'slug' };
}

/** The index partition listing every term of a kind, by name. */
export function termPartition(prefix: string, kind: TermKind): string {
  return `${prefix}#${kind}#all`;
}

/**
 * Sorts terms by name, ignoring case, then by id so equal names keep a stable
 * order. The separator is U+0000, which sorts below every character a name
 * holds, so `apple` lists before `apple pie`; with `#`, a space or `!` in a
 * longer name would sort first. The id is encoded, as in every key.
 */
export function nameSortKey(name: string, id: string): string {
  return `${name.toLowerCase()}\u0000${part(id)}`;
}

/** The base-table partition listing a category's children by name; no parent lists the top level. */
export function childrenPartition(prefix: string, parentId: string | undefined): string {
  return `${prefix}#category#children#${part(parentId ?? '')}`;
}

/** A category's entry in its parent's children partition. */
export function childKey(
  prefix: string,
  category: { id: string; name: string; parentId?: string | undefined }
): Key {
  return {
    pk: childrenPartition(prefix, category.parentId),
    sk: nameSortKey(category.name, category.id),
  };
}

/**
 * The category tree's version: every change to the tree's shape (a category
 * created under a parent, moved, renamed so its child entry moves, or removed)
 * writes it, conditioned on the version read before checking the tree. Of two
 * such changes that overlap, one fails as a `conflict`, so racing writes cannot
 * make a cycle or a tree too deep, and a parent cannot vanish under a child.
 */
export function treeKey(prefix: string): Key {
  return { pk: `${prefix}#category#tree`, sk: 'tree' };
}

/**
 * The base-table partition holding a term's memberships: one item per article
 * that references the term, keyed by the article's id. A term remove reads it
 * to see whether the term is still in use.
 */
export function membershipPartition(prefix: string, kind: TermKind, termId: string): string {
  return `${prefix}#terms#${kind}#${part(termId)}`;
}

/** One article's membership of a term. */
export function membershipKey(
  prefix: string,
  kind: TermKind,
  termId: string,
  articleId: string
): Key {
  return { pk: membershipPartition(prefix, kind, termId), sk: part(articleId) };
}

/**
 * The index partition of a term's articles in one status, sorted like that
 * status's list. Author memberships are indexed in every status, so an admin
 * can list an author's drafts; category and tag memberships only when the
 * article is published (the term's archive), which keeps the index sparse.
 */
export function termStatusPartition(
  prefix: string,
  kind: TermKind,
  termId: string,
  status: ContentStatus
): string {
  return `${prefix}#article#${kind}#${part(termId)}#${status}`;
}

/**
 * The index partition of a term's archive: memberships of published articles
 * only, sorted by `publishedAt` like the published status list.
 */
export function archivePartition(prefix: string, kind: TermKind, termId: string): string {
  return termStatusPartition(prefix, kind, termId, 'published');
}

/**
 * The longest path a key holds as it is. DynamoDB caps a sort key at 1024
 * bytes, and a normalized path runs to MAX_REDIRECT_LENGTH (2048) characters.
 */
const PATH_IN_KEY = 900;

/**
 * A normalized path as a key part. Normalized paths are printable ASCII with
 * no `#` (normalizePath percent-encodes everything else), so they go into keys
 * as they are. A path longer than PATH_IN_KEY keeps its first characters, then
 * U+0000 and its SHA-256: no normalized path holds U+0000, so a cut path can't
 * meet a whole one, and reads still check the stored path.
 */
export function pathPart(path: string): string {
  if (path.length <= PATH_IN_KEY) return path;
  const hash = createHash('sha256').update(path).digest('hex');
  return `${path.slice(0, PATH_IN_KEY - hash.length - 1)}\u0000${hash}`;
}

/** A path redirect: `<prefix>#redirect#<from>`, sort key `redirect`. */
export function redirectKey(prefix: string, from: string): Key {
  return { pk: `${prefix}#redirect#${pathPart(from)}`, sk: 'redirect' };
}

/**
 * The index partition of the redirects to a path, sorted by the path they
 * come from. Only path targets are indexed: an absolute URL is never looked up.
 */
export function redirectTargetPartition(prefix: string, to: string): string {
  return `${prefix}#redirect#to#${pathPart(to)}`;
}

/**
 * The base-table partition listing every redirect by the path it comes from.
 * The index already holds each redirect's target entry, so the list is a
 * second, small item per redirect.
 */
export function redirectListPartition(prefix: string): string {
  return `${prefix}#redirect#all`;
}

/** A redirect's entry in the list partition. */
export function redirectListKey(prefix: string, from: string): Key {
  return { pk: redirectListPartition(prefix), sk: pathPart(from) };
}

/** The index partition listing one kind of item in one status. */
export function statusPartition(prefix: string, kind: ItemKind, status: ContentStatus): string {
  return `${prefix}#${kind}#status#${status}`;
}

/**
 * The index sort key: the time that orders the status's list, then the id.
 * Published and archived items sort by `publishedAt` (archived drafts by
 * `updatedAt`), scheduled ones by `scheduledFor`, the rest by `updatedAt`.
 * Timestamps are UTC ISO strings of one shape, so they sort as text.
 */
export function statusSortKey(item: SortFields): string {
  const time = timeFor(item);
  // Schemas accept any offset; the key needs UTC so `+02:00` times sort right.
  return `${toUtcTimestamp(time) ?? time}#${part(item.id)}`;
}

/** The fields `statusSortKey` reads. */
export interface SortFields {
  id: string;
  status: ContentStatus;
  updatedAt: string;
  publishedAt?: string | undefined;
  scheduledFor?: string | undefined;
}

function timeFor(item: SortFields): string {
  switch (item.status) {
    case 'published':
    case 'archived':
      return item.publishedAt ?? item.updatedAt;
    case 'scheduled':
      return item.scheduledFor ?? item.updatedAt;
    case 'draft':
    case 'in_review':
      return item.updatedAt;
  }
}

/**
 * Pagination cursors are the query's LastEvaluatedKey, base64url-encoded. They
 * are opaque to callers, but they come back from clients, so `decodeCursor`
 * accepts only non-empty string values whose index partition is the one being
 * queried and whose item key is one of the list's items (`itemKeyPrefix` is
 * `<prefix>#<kind>#`): a cursor can't move a query into another site or status.
 */
export function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

export function decodeCursor(
  cursor: string,
  names: KeyNames,
  partition: string,
  itemKeyPrefix: string
): Record<string, string> | undefined {
  const key = cursorKey(cursor, [names.pk, names.sk, names.gsi1pk, names.gsi1sk]);
  if (key === undefined) return undefined;
  // The item key too must be one of this list's items, or DynamoDB rejects it with a 500.
  const ours =
    key[names.gsi1pk] === partition &&
    key[names.sk] === 'item' &&
    key[names.pk]?.startsWith(itemKeyPrefix) === true;
  return ours ? key : undefined;
}

/**
 * `decodeCursor` for a list read from the base table (a category's
 * children): the cursor holds only the table key, and its partition must be
 * the one being queried.
 */
export function decodeTableCursor(
  cursor: string,
  names: KeyNames,
  partition: string
): Record<string, string> | undefined {
  const key = cursorKey(cursor, [names.pk, names.sk]);
  return key?.[names.pk] === partition ? key : undefined;
}

/**
 * `decodeCursor` for a term's archive: the index partition must be the
 * archive's, and the item key one of that term's memberships.
 */
export function decodeArchiveCursor(
  cursor: string,
  names: KeyNames,
  partition: string,
  membershipPartition: string
): Record<string, string> | undefined {
  const key = cursorKey(cursor, [names.pk, names.sk, names.gsi1pk, names.gsi1sk]);
  if (key === undefined) return undefined;
  return key[names.gsi1pk] === partition && key[names.pk] === membershipPartition ? key : undefined;
}

/**
 * Where a merged list (several statuses at once) goes on in one partition: the
 * key of the last record taken from it, `true` when none has been taken yet,
 * or `false` when it is used up.
 */
export type MergedStart = Record<string, string> | boolean;

/** A merged list's cursor: where each status's partition goes on. */
export function encodeMergedCursor(starts: Record<string, MergedStart>): string {
  return Buffer.from(JSON.stringify({ merged: starts }), 'utf8').toString('base64url');
}

/**
 * A merged list's cursor, when it names exactly `statuses` and every key in it
 * is a table and index key that `fits` the status it continues.
 */
export function decodeMergedCursor(
  cursor: string,
  names: KeyNames,
  statuses: readonly string[],
  fits: (status: string, key: Record<string, string>) => boolean
): Record<string, MergedStart> | undefined {
  const value = parseCursor(cursor);
  if (!isObject(value) || Object.keys(value).length !== 1) return undefined;
  const merged = value['merged'];
  if (!isObject(merged)) return undefined;
  const entries = Object.entries(merged);
  const wanted = new Set(statuses);
  if (entries.length !== wanted.size) return undefined;
  const attributes = [names.pk, names.sk, names.gsi1pk, names.gsi1sk];
  const starts: Record<string, MergedStart> = {};
  for (const [status, start] of entries) {
    if (!wanted.has(status)) return undefined;
    if (typeof start === 'boolean') {
      starts[status] = start;
      continue;
    }
    const key = keyFrom(start, attributes);
    if (key === undefined || !fits(status, key)) return undefined;
    starts[status] = key;
  }
  return starts;
}

function parseCursor(cursor: string): unknown {
  try {
    return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The cursor's key, when it holds exactly the given attributes, each a non-empty string. */
function cursorKey(cursor: string, attributes: string[]): Record<string, string> | undefined {
  return keyFrom(parseCursor(cursor), attributes);
}

/** The value as a key, when it holds exactly the given attributes, each a non-empty string. */
function keyFrom(value: unknown, attributes: string[]): Record<string, string> | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value);
  const allowed = new Set(attributes);
  if (entries.length !== allowed.size) return undefined;
  const key: Record<string, string> = {};
  for (const [name, v] of entries) {
    if (!allowed.has(name) || typeof v !== 'string' || v === '') return undefined;
    key[name] = v;
  }
  return key;
}
