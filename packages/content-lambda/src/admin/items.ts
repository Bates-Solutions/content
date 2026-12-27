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
import { type RequestContext, invalid, listPage, refused, revisionOf } from './common.js';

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

/**
 * The article and page routes: `/{articles|pages}`, `/{kind}/:id`,
 * `/{kind}/:id/actions`, the kept versions under `/{kind}/:id/history` and
 * the working copy at `/{kind}/:id/working`.
 */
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
      { method: 'GET', pattern: path, handle: (request) => list(kind, repo, request) },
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
      {
        method: 'GET',
        pattern: `${one}/history`,
        handle: (request, { id }) =>
          listPage(request, (options) => repo.history(id as string, options)),
      },
      {
        method: 'GET',
        pattern: `${one}/history/:rev`,
        handle: (_request, { id, rev }) => version(repo, id as string, rev as string),
      },
      {
        method: 'GET',
        pattern: `${one}/working`,
        handle: (_request, { id }) => getWorking(repo, id as string),
      },
      {
        method: 'PUT',
        pattern: `${one}/working`,
        handle: (request, { id }, context) =>
          saveWorking(repo, shape, id as string, request, context),
      },
      {
        method: 'DELETE',
        pattern: `${one}/working`,
        handle: (request, { id }, context) => discardWorking(repo, id as string, request, context),
      },
      {
        method: 'POST',
        pattern: `${one}/working/apply`,
        handle: (request, { id }, context) =>
          applyWorking(repo, tag, id as string, request, context),
      },
      {
        method: 'POST',
        pattern: `${one}/history/:rev/restore`,
        handle: (request, { id, rev }, context) =>
          restore(repo, tag, id as string, rev as string, request, context),
      },
    ] satisfies Route<RequestContext>[];
  });

  /**
   * `?status=` takes one status or several, comma separated (merged newest
   * first); `?author=` lists an author's articles, in every status unless
   * `status` narrows it.
   */
  function list(
    kind: 'article' | 'page',
    repo: Repo,
    request: AdminRequest
  ): Promise<AdminResponse> {
    const { status, author } = request.query;
    const statuses = status?.split(',');
    const known: readonly string[] = CONTENT_STATUSES;
    if (
      (statuses === undefined && author === undefined) ||
      statuses?.some((s) => !known.includes(s)) === true
    ) {
      return Promise.resolve(
        problem(
          400,
          'bad_request',
          `status must be one or more of ${CONTENT_STATUSES.join(', ')}, comma separated`
        )
      );
    }
    const chosen = statuses as ContentStatus[] | undefined;
    if (author !== undefined) {
      if (kind !== 'article') {
        return Promise.resolve(problem(400, 'bad_request', 'only articles have authors'));
      }
      if (author === '') return Promise.resolve(problem(400, 'bad_request', 'author is empty'));
      return listPage(request, (options) =>
        store.articles.listByAuthor(author, { ...options, statuses: chosen })
      );
    }
    const [one] = chosen ?? [];
    return listPage(request, (options) =>
      repo.list(chosen?.length === 1 && one !== undefined ? one : (chosen ?? []), options)
    );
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
    if (issues.length > 0) return invalid(issues);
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
    const checked = contentChanges(shape, fields);
    if (!checked.ok) return invalid(checked.issues);
    // JSON has no undefined: null clears an optional field.
    const changes = Object.fromEntries(
      Object.entries(checked.changes).map(([field, value]) => [field, value ?? undefined])
    );

    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    if (!canEdit(actor, before.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.update(id, rev, changes, now);
    if (!result.ok) return storeError(result);
    await announceEdit(tag, before.item, result.value.item);
    return json(200, result.value);
  }

  /**
   * The events for a content change to a published item: `urlChanged` when
   * it moved and the host gives `urlFor`, else `published`. A content change
   * never changes status, so an item that isn't published has none.
   */
  async function announceEdit(
    tag: (item: Item) => ContentItem,
    before: Item,
    after: Item
  ): Promise<void> {
    if (after.status !== 'published') return;
    const previousUrl = movedFrom(before, after) ? oldUrl(tag(before)) : undefined;
    if (previousUrl !== undefined && events?.urlChanged !== undefined) {
      await fireEvent('urlChanged', events.urlChanged, [[tag(after), previousUrl]], log);
    } else {
      await fireEvent('published', events?.published, [[tag(after)]], log);
    }
  }

  async function getWorking(repo: Repo, id: string): Promise<AdminResponse> {
    const copy = await repo.getWorking(id);
    return copy === undefined ? storeError({ ok: false, error: 'not_found' }) : json(200, copy);
  }

  /**
   * Saves the item's working copy for anyone who may edit it. The body is the
   * changes, as for `PATCH`, with the `rev` they were made from; a rev the item
   * has moved on from is kept, and applying is then 409.
   */
  async function saveWorking(
    repo: Repo,
    shape: ReadonlySet<string>,
    id: string,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const { rev: revField, ...fields } = body.value;
    const rev = revisionOf(request, revField);
    if (typeof rev !== 'number') return rev;
    const checked = contentChanges(shape, fields);
    if (!checked.ok) return invalid(checked.issues);
    const found = await repo.get(id);
    if (found === undefined) return storeError({ ok: false, error: 'not_found' });
    if (!canEdit(actor, found.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.saveWorking(id, rev, checked.changes, actor.authorId, now);
    return result.ok ? json(200, result.value) : storeError(result);
  }

  /** Drops the working copy; with `?saveId=`, only that save of it (409 when a newer one landed). */
  async function discardWorking(
    repo: Repo,
    id: string,
    request: AdminRequest,
    { actor }: RequestContext
  ): Promise<AdminResponse> {
    const found = await repo.get(id);
    if (found === undefined) return storeError({ ok: false, error: 'not_found' });
    if (!canEdit(actor, found.item)) return storeError({ ok: false, error: 'forbidden' });
    const saveId = request.query['saveId'];
    if (saveId === '') return problem(400, 'bad_request', 'saveId must not be empty');
    const result = await repo.discardWorking(id, saveId);
    return result.ok ? noContent() : storeError(result);
  }

  /**
   * Applies the working copy to the item at the body's `rev` (or `If-Match`), as
   * a `PATCH`; with a `saveId` (in the body, or `?saveId=` beside `If-Match`),
   * only that save of it (409 otherwise).
   */
  async function applyWorking(
    repo: Repo,
    tag: (item: Item) => ContentItem,
    id: string,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const body = optionalBody(request);
    if (!body.ok) return body.response;
    const rev = revisionOf(request, body.value['rev']);
    if (typeof rev !== 'number') return rev;
    const saveId = body.value['saveId'] ?? request.query['saveId'];
    if (saveId !== undefined && (typeof saveId !== 'string' || saveId === '')) {
      return problem(400, 'bad_request', 'saveId must be a non-empty string');
    }
    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    if (!canEdit(actor, before.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.applyWorking(id, rev, now, saveId);
    if (!result.ok) return storeError(result);
    await announceEdit(tag, before.item, result.value.item);
    return json(200, result.value);
  }

  /** A JSON object body, or `{}` when there is none: `If-Match` alone can carry the rev. */
  function optionalBody(request: AdminRequest): ReturnType<typeof readJsonObject> {
    return (request.body ?? '') === ''
      ? { ok: true, value: {} }
      : readJsonObject(request, maxBodyBytes);
  }

  async function version(repo: Repo, id: string, param: string): Promise<AdminResponse> {
    const from = versionOf(param);
    if (from === undefined) return problem(400, 'bad_request', 'rev must be a whole number');
    const found = await repo.historyAt(id, from);
    return found === undefined ? storeError({ ok: false, error: 'not_found' }) : json(200, found);
  }

  /**
   * Writes the version kept at the path's rev back over the item, for anyone
   * who may edit it. The body's `rev` (or `If-Match`) is the item's current
   * revision, as for an update.
   */
  async function restore(
    repo: Repo,
    tag: (item: Item) => ContentItem,
    id: string,
    param: string,
    request: AdminRequest,
    { actor, now }: RequestContext
  ): Promise<AdminResponse> {
    const from = versionOf(param);
    if (from === undefined) return problem(400, 'bad_request', 'rev must be a whole number');
    const body = optionalBody(request);
    if (!body.ok) return body.response;
    const rev = revisionOf(request, body.value['rev']);
    if (typeof rev !== 'number') return rev;
    const before = await current(repo, id, rev);
    if (!before.ok) return before.response;
    if (!canEdit(actor, before.item)) return storeError({ ok: false, error: 'forbidden' });
    const result = await repo.restore(id, rev, from, now);
    if (!result.ok) return storeError(result);
    await announceEdit(tag, before.item, result.value.item);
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
      return invalid([
        refused('action', 'must be { type } with a known type, and { type: "schedule", at }'),
      ]);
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
 * The content fields of a `PATCH` or working copy body, `null` kept: the
 * workflow fields, `id`, `ownerId` and unknown fields are refused.
 */
function contentChanges(
  shape: ReadonlySet<string>,
  fields: Record<string, unknown>
): { ok: true; changes: Record<string, unknown> } | { ok: false; issues: Issue[] } {
  const changes: Record<string, unknown> = {};
  const issues: Issue[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (WORKFLOW_ONLY.has(field)) issues.push(refused(field, 'changes only through actions'));
    else if (field === 'id' || field === 'ownerId') issues.push(refused(field, 'cannot change'));
    else if (!shape.has(field)) issues.push(refused(field, 'is not a field'));
    else changes[field] = value;
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, changes };
}

/** A version's rev from the path: a whole number from 1. */
function versionOf(param: string): number | undefined {
  const rev = /^\d+$/.test(param) ? Number(param) : 0;
  return Number.isSafeInteger(rev) && rev >= 1 ? rev : undefined;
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
