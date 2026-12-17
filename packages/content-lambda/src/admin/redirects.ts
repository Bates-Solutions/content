import type { ContentStore, Issue, RedirectInput } from '@bates-solutions/content-dynamodb';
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
  optionalRevision,
  refused,
  revisionOf,
} from './common.js';

export interface RedirectRoutesOptions {
  store: Pick<ContentStore, 'redirects'>;
  maxBodyBytes: number;
}

const FIELDS: ReadonlySet<string> = new Set(['from', 'to', 'status']);

/**
 * Redirect routes, on `/redirects` with the path in the query or body, since
 * a path doesn't fit in one segment. Anyone signed in reads; only editors
 * write.
 */
export function redirectRoutes(options: RedirectRoutesOptions): Route<RequestContext>[] {
  const { store, maxBodyBytes } = options;
  const { redirects } = store;
  return [
    {
      method: 'GET',
      pattern: 'redirects',
      handle: (request) =>
        request.query['from'] === undefined
          ? listPage(request, (o) => redirects.list(o))
          : get(request.query['from']),
    },
    {
      method: 'PUT',
      pattern: 'redirects',
      handle: (request, _params, { actor, now }) => forEditors(actor, () => put(request, now)),
    },
    {
      method: 'DELETE',
      pattern: 'redirects',
      handle: (request, _params, { actor }) => forEditors(actor, () => remove(request)),
    },
  ];

  async function get(from: string): Promise<AdminResponse> {
    const found = await redirects.get(from);
    return found === undefined ? storeError({ ok: false, error: 'not_found' }) : json(200, found);
  }

  /**
   * Adds a redirect, or with the `rev` read changes the one from the same
   * path. Without a rev a path that has one is 409 `exists`, so a stale
   * screen never overwrites. `remaining` in the result asks for another put.
   */
  async function put(request: AdminRequest, now: string): Promise<AdminResponse> {
    const body = readJsonObject(request, maxBodyBytes);
    if (!body.ok) return body.response;
    const { rev: revField, ...fields } = body.value;
    const rev = optionalRevision(request, revField);
    if (rev !== undefined && typeof rev !== 'number') return rev;
    const issues: Issue[] = [];
    for (const field of Object.keys(fields)) {
      if (!FIELDS.has(field)) issues.push(refused(field, 'is not a field'));
    }
    const { from, to, status } = fields;
    if (typeof from !== 'string') issues.push(refused('from', 'must be a path'));
    if (typeof to !== 'string') issues.push(refused('to', 'must be a path or URL'));
    if (issues.length > 0) return invalid(issues);
    // The store checks status against content-core's schema; null takes the default.
    const input = { from, to, status: status ?? undefined } as RedirectInput;
    const result = await redirects.put(input, now, { rev: rev ?? 'new' });
    if (!result.ok) return storeError(result);
    return json(rev === undefined ? 201 : 200, result.value);
  }

  async function remove(request: AdminRequest): Promise<AdminResponse> {
    const from = request.query['from'];
    if (from === undefined) return problem(400, 'bad_request', 'from is required');
    const rev = revisionOf(request, request.query['rev']);
    if (typeof rev !== 'number') return rev;
    const result = await redirects.remove(from, rev);
    return result.ok ? noContent() : storeError(result);
  }
}
