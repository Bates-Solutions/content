import {
  type Actor,
  type Article,
  CONTENT_STATUSES,
  type ContentStatus,
  type Page,
  type WorkflowAction,
  articleSchema,
  pageSchema,
} from '@bates-solutions/content-core';
import type {
  ContentStore,
  Issue,
  ItemRepository,
  ListOptions,
  Stored,
} from '@bates-solutions/content-dynamodb';
import { storeError } from '../errors.js';
import {
  type ContentItem,
  type Log,
  type PublishEvents,
  describeError,
  fireEvent,
} from '../events.js';
import {
  type AdminRequest,
  type AdminResponse,
  json,
  noContent,
  problem,
  readJsonObject,
} from '../http.js';
import type { Route } from '../router.js';

/** Who is asking and when, for one request. */
export interface RequestContext {
  actor: Actor;
  now: string;
}

export interface ItemRoutesOptions {
  store: Pick<ContentStore, 'articles' | 'pages'>;
  events: PublishEvents | undefined;
  urlFor: ((item: ContentItem) => string) | undefined;
  maxBodyBytes: number;
  log: Log;
}

type Item = Article | Page;
/** Both repositories, with their inputs loosened: the API validates fields itself, then the store parses. */
type Repo = ItemRepository<Item, Record<string, unknown>, Record<string, unknown>>;

/** Fields only the workflow and the store set. */
const WORKFLOW_ONLY: ReadonlySet<string> = new Set([
  'status',
  'scheduledFor',
  'publishedAt',
  'createdAt',
  'updatedAt',
]);

const ACTIONS: ReadonlySet<string> = new Set<WorkflowAction['type']>([
  'submit',
  'return',
  'schedule',
  'unschedule',
  'publish',
  'unpublish',
  'archive',
  'restore',
]);

/** Statuses an item must leave, through an action, before it can be removed. */
const LIVE: ReadonlySet<ContentStatus> = new Set(['published', 'scheduled']);

/**
 * Who may change an item's content. Editors change anything; authors their
 * own items; contributors their own items until they are scheduled or
 * published, as in WordPress.
 */
export function canEdit(actor: Actor, item: Item): boolean {
  if (actor.role === 'editor') return true;
  if (actor.authorId !== item.ownerId) return false;
  return actor.role === 'author' || item.status === 'draft' || item.status === 'in_review';
}

/**
 * Who may remove an item that isn't live. Editors remove any; authors and
 * contributors only their own drafts.
 */
export function canRemove(actor: Actor, item: Item): boolean {
  if (actor.role === 'editor') return true;
  return actor.authorId === item.ownerId && item.status === 'draft';
}

/** The article and page routes: `/{articles|pages}`, `/{kind}/:id` and `/{kind}/:id/actions`. */
export function itemRoutes(options: ItemRoutesOptions): Route<RequestContext>[] {
  const { store, events, urlFor, maxBodyBytes, log } = options;
  const kinds = [
    { path: 'articles', kind: 'article', repo: store.articles, fields: articleSchema.shape },
    { path: 'pages', kind: 'page', repo: store.pages, fields: pageSchema.shape },
  ] as const;
  return kinds.flatMap(({ path, kind, repo: typed, fields }) => {
    const repo = typed as unknown as Repo;
    const shape = new Set(Object.keys(fields));
    const tag = (item: Item) => ({ kind, item }) as ContentItem;
    const one = `${path}/:id`;
    return [
      { method: 'GET', pattern: path, handle: (request) => list(repo, request) },
      { method: 'GET', pattern: one, handle: (_request, { id }) => get(repo, id as string) },
      {
        method: 'POST',
        pattern: path,
        handle: (request, _params, context) => create(repo, shape, request, context),
      },
      {
        method: 'PATCH',
        pattern: one,
        handle: (request, { id }, context) =>
          update(repo, shape, tag, id as string, request, context),
      },
      {
        method: 'DELETE',
        pattern: one,
        handle: (request, { id }, context) => remove(repo, id as string, request, context),
      },
      {
        method: 'POST',
        pattern: `${one}/actions`,
        handle: (request, { id }, context) => act(repo, tag, id as string, request, context),
      },
    ] satisfies Route<RequestContext>[];
  });

  async function list(repo: Repo, request: AdminRequest): Promise<AdminResponse> {
    const { status, limit, cursor } = request.query;
    if (status === undefined || !(CONTENT_STATUSES as readonly string[]).includes(status)) {
      return problem(400, 'bad_request', `status must be one of ${CONTENT_STATUSES.join(', ')}`);
    }
    const listOptions: ListOptions = {};
    if (limit !== undefined) {
      const n = /^\d+$/.test(limit) ? Number(limit) : 0;
      if (n < 1 || n > 100) return problem(400, 'bad_request', 'limit must be from 1 to 100');
      listOptions.limit = n;
    }
    if (cursor !== undefined) listOptions.cursor = cursor;
    try {
      const page = await repo.list(status as ContentStatus, listOptions);
      return json(200, page);
    } catch (error) {
      // The store refuses a cursor from another list, or a garbled one, with a RangeError.
      if (error instanceof RangeError) return problem(400, 'bad_request', 'cursor is not valid');
      throw error;
    }
  }

  async function get(repo: Repo, id: string): Promise<AdminResponse> {
    const found = await repo.get(id);
    return found === undefined ? storeError({ ok: false, error: 'not_found' }) : json(200, found);
  }

  async function create(
    repo: Repo,
    shape: ReadonlySet<string>,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const input: Record<string, unknown> = {};
    const issues: Issue[] = [];
    for (const [field, value] of Object.entries(body.value)) {
      if (WORKFLOW_ONLY.has(field)) issues.push(refused(field, 'is set by the workflow'));
      else if (!shape.has(field)) issues.push(refused(field, 'is not a field'));
      else if (value !== null) input[field] = value;
    }
    if (issues.length > 0) return json(422, { error: 'invalid', issues });
    const ownerId = input['ownerId'] ?? actor.authorId;
    if (ownerId !== actor.authorId && actor.role !== 'editor') {
      return storeError({ ok: false, error: 'forbidden' });
    }
    const result = await repo.create(
      { ...input, id: input['id'] ?? crypto.randomUUID(), ownerId },
      now
    );
    return result.ok ? json(201, result.value) : storeError(result);
  }

  async function update(
    repo: Repo,
    shape: ReadonlySet<string>,
    tag: (item: Item) => ContentItem,
    id: string,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const { rev: revField, ...fields } = body.value;
    const rev = revisionOf(request, revField);
    if (typeof rev !== 'number') return rev;
    const changes: Record<string, unknown> = {};
    const issues: Issue[] = [];
    for (const [field, value] of Object.entries(fields)) {
      if (WORKFLOW_ONLY.has(field)) issues.push(refused(field, 'changes only through actions'));
      else if (field === 'id' || field === 'ownerId') issues.push(refused(field, 'cannot change'));
      else if (!shape.has(field)) issues.push(refused(field, 'is not a field'));
      // JSON has no undefined: null clears an optional field.
      else changes[field] = value ?? undefined;
    }
    if (issues.length > 0) return json(422, { error: 'invalid', issues });

    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    if (!canEdit(actor, before.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.update(id, rev, changes, now);
    if (!result.ok) return storeError(result);

    const after = result.value.item;
    // An update never changes status, so this is a change to a live item.
    if (after.status === 'published') {
      const previousUrl = movedFrom(before.item, after) ? oldUrl(tag(before.item)) : undefined;
      if (previousUrl !== undefined && events?.urlChanged !== undefined) {
        await fireEvent('urlChanged', events.urlChanged, [[tag(after), previousUrl]], log);
      } else {
        await fireEvent('published', events?.published, [[tag(after)]], log);
      }
    }
    return json(200, result.value);
  }

  /**
   * The item's URL before a move, from the host's `urlFor`. The write has
   * happened, so a `urlFor` that throws is logged and the move is announced as
   * a plain `published`.
   */
  function oldUrl(item: ContentItem): string | undefined {
    if (urlFor === undefined) return undefined;
    try {
      return urlFor(item);
    } catch (error) {
      log(
        `content-lambda: urlFor failed for ${item.kind} ${item.item.id}: ${describeError(error)}`
      );
      return undefined;
    }
  }

  async function act(
    repo: Repo,
    tag: (item: Item) => ContentItem,
    id: string,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const rev = revisionOf(request, body.value['rev']);
    if (typeof rev !== 'number') return rev;
    const action = actionOf(body.value['action']);
    if (action === undefined) {
      return json(422, {
        error: 'invalid',
        issues: [
          refused('action', 'must be { type } with a known type, and { type: "schedule", at }'),
        ],
      });
    }
    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    const result = await repo.act(id, rev, action, actor, now);
    if (!result.ok) return storeError(result);

    const after = result.value.item;
    if (action.type === 'publish') {
      await fireEvent('published', events?.published, [[tag(after)]], log);
    } else if (before.item.status === 'published' && after.status !== 'published') {
      await fireEvent('unpublished', events?.unpublished, [[tag(after)]], log);
    }
    return json(200, result.value);
  }

  async function remove(
    repo: Repo,
    id: string,
    request: AdminRequest,
    { actor }: RequestContext
  ): Promise<AdminResponse> {
    const rev = revisionOf(request, request.query['rev']);
    if (typeof rev !== 'number') return rev;
    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    if (LIVE.has(before.item.status)) {
      return problem(409, 'live', `a ${before.item.status} item must be unpublished first`);
    }
    if (!canRemove(actor, before.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.remove(id, rev);
    return result.ok ? noContent() : storeError(result);
  }
}

/** The item at `rev`: 404 when it's gone, 409 when it has moved on. */
async function current(
  repo: Repo,
  id: string,
  rev: number
): Promise<{ ok: true; item: Item } | { ok: false; response: AdminResponse }> {
  const found: Stored<Item> | undefined = await repo.get(id);
  if (found === undefined)
    return { ok: false, response: storeError({ ok: false, error: 'not_found' }) };
  if (found.rev !== rev)
    return { ok: false, response: storeError({ ok: false, error: 'conflict' }) };
  return { ok: true, item: found.item };
}

/**
 * The revision the caller read: `rev` in the body (or the query, for DELETE),
 * else an `If-Match` header holding the number. Missing is 428; malformed is 400.
 */
function revisionOf(request: AdminRequest, given: unknown): number | AdminResponse {
  if (given !== undefined) {
    const rev = typeof given === 'string' && /^\d+$/.test(given) ? Number(given) : given;
    if (typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0) return rev;
    return problem(400, 'bad_request', 'rev must be a whole number');
  }
  const header = request.headers['if-match'];
  if (header === undefined) {
    return problem(428, 'rev_required', 'send the rev you read, as rev or If-Match');
  }
  const match = /^(?:W\/)?(?:"(\d+)"|(\d+))$/.exec(header.trim());
  if (match === null) return problem(400, 'bad_request', 'If-Match must hold a rev');
  return Number(match[1] ?? match[2]);
}

function actionOf(value: unknown): WorkflowAction | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, at } = value as { type?: unknown; at?: unknown };
  if (typeof type !== 'string' || !ACTIONS.has(type)) return undefined;
  if (type === 'schedule') return typeof at === 'string' ? { type, at } : undefined;
  return { type } as WorkflowAction;
}

/** True when the item's URL changed: an article's slug, or a page's slug or parent. */
function movedFrom(before: Item, after: Item): boolean {
  // Articles have no parent: both sides are undefined.
  return before.slug !== after.slug || (before as Page).parentId !== (after as Page).parentId;
}

function refused(field: string, message: string): Issue {
  return { path: [field], message: `${field} ${message}` };
}
