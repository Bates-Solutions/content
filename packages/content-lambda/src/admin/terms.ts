import {
  type Author,
  type Category,
  type Tag,
  authorSchema,
  categorySchema,
  tagSchema,
} from '@bates-solutions/content-core';
import type { ContentStore, Issue, TermRepository } from '@bates-solutions/content-dynamodb';
import { storeError } from '../errors.js';
import {
  type AdminRequest,
  type AdminResponse,
  json,
  noContent,
  problem,
  readJsonObject,
} from '../http.js';
import type { Route } from '../router.js';
import {
  type RequestContext,
  forEditors,
  invalid,
  listPage,
  refused,
  revisionOf,
} from './common.js';

export interface TermRoutesOptions {
  store: Pick<ContentStore, 'categories' | 'tags' | 'authors'>;
  maxBodyBytes: number;
}

type Term = Category | Tag | Author;
/** The three repositories, with their inputs loosened: the API checks field names, the store parses. */
type Repo = TermRepository<Term, Record<string, unknown>>;

/**
 * Category, tag and author routes: `/{categories|tags|authors}` and
 * `/{kind}/:id`, plus `/categories/:id/children`. Anyone signed in reads;
 * only editors write. A term's writes fire no publish events.
 */
export function termRoutes(options: TermRoutesOptions): Route<RequestContext>[] {
  const { store, maxBodyBytes } = options;
  const kinds = [
    { path: 'categories', repo: store.categories, fields: categorySchema.shape },
    { path: 'tags', repo: store.tags, fields: tagSchema.shape },
    { path: 'authors', repo: store.authors, fields: authorSchema.shape },
  ] as const;
  const routes = kinds.flatMap(({ path, repo: typed, fields }) => {
    const repo = typed as unknown as Repo;
    const shape = new Set(Object.keys(fields));
    const one = `${path}/:id`;
    return [
      {
        method: 'GET',
        pattern: path,
        handle: (request) =>
          path === 'categories' && request.query['top'] !== undefined
            ? topCategories(request)
            : listPage(request, (o) => repo.list(o)),
      },
      { method: 'GET', pattern: one, handle: (_request, { id }) => get(repo, id as string) },
      {
        method: 'POST',
        pattern: path,
        handle: (request, _params, { actor }) =>
          forEditors(actor, () => create(repo, shape, request)),
      },
      {
        method: 'PATCH',
        pattern: one,
        handle: (request, { id }, { actor }) =>
          forEditors(actor, () => update(repo, shape, id as string, request)),
      },
      {
        method: 'DELETE',
        pattern: one,
        handle: (request, { id }, { actor }) =>
          forEditors(actor, () => remove(repo, id as string, request)),
      },
    ] satisfies Route<RequestContext>[];
  });
  routes.push({
    method: 'GET',
    pattern: 'categories/:id/children',
    handle: async (request, { id }) => {
      if ((await store.categories.get(id as string)) === undefined) {
        return storeError({ ok: false, error: 'not_found' });
      }
      return listPage(request, (o) => store.categories.children(id, o));
    },
  });
  return routes;

  /** `GET /categories?top=true`: the top-level categories, in tree order. */
  function topCategories(request: AdminRequest): Promise<AdminResponse> {
    if (request.query['top'] !== 'true') {
      return Promise.resolve(problem(400, 'bad_request', 'top must be true'));
    }
    return listPage(request, (o) => store.categories.children(undefined, o));
  }

  async function get(repo: Repo, id: string): Promise<AdminResponse> {
    const found = await repo.get(id);
    return found === undefined ? storeError({ ok: false, error: 'not_found' }) : json(200, found);
  }

  async function create(
    repo: Repo,
    shape: ReadonlySet<string>,
    request: AdminRequest
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const input: Record<string, unknown> = {};
    const issues: Issue[] = [];
    for (const [field, value] of Object.entries(body.value)) {
      if (!shape.has(field)) issues.push(refused(field, 'is not a field'));
      else if (value !== null) input[field] = value;
    }
    if (issues.length > 0) return invalid(issues);
    const result = await repo.create({ ...input, id: input['id'] ?? crypto.randomUUID() } as Term);
    return result.ok ? json(201, result.value) : storeError(result);
  }

  async function update(
    repo: Repo,
    shape: ReadonlySet<string>,
    id: string,
    request: AdminRequest
  ): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const { rev: revField, ...fields } = body.value;
    const rev = revisionOf(request, revField);
    if (typeof rev !== 'number') return rev;
    const changes: Record<string, unknown> = {};
    const issues: Issue[] = [];
    for (const [field, value] of Object.entries(fields)) {
      if (field === 'id') issues.push(refused(field, 'cannot change'));
      else if (!shape.has(field)) issues.push(refused(field, 'is not a field'));
      // JSON has no undefined: null clears an optional field, and a category's parentId moves it to the top.
      else changes[field] = value ?? undefined;
    }
    if (issues.length > 0) return invalid(issues);
    const result = await repo.update(id, rev, changes);
    return result.ok ? json(200, result.value) : storeError(result);
  }

  async function remove(repo: Repo, id: string, request: AdminRequest): Promise<AdminResponse> {
    const rev = revisionOf(request, request.query['rev']);
    if (typeof rev !== 'number') return rev;
    const result = await repo.remove(id, rev);
    return result.ok ? noContent() : storeError(result);
  }
}
