import type { Actor } from '@bates-solutions/content-core';
import type { Issue, ListOptions } from '@bates-solutions/content-dynamodb';
import { storeError } from '../errors.js';
import { type AdminRequest, type AdminResponse, json, problem } from '../http.js';

/** Who is asking and when, for one request. */
export interface RequestContext {
  actor: Actor;
  now: string;
}

/**
 * A page of a list, from `limit` (1 to 100) and `cursor` in the query. The
 * store refuses a cursor from another list, or a garbled one, with a
 * RangeError: that is 400.
 */
export async function listPage(
  request: AdminRequest,
  read: (options: ListOptions) => Promise<{ items: readonly unknown[]; cursor?: string }>
): Promise<AdminResponse> {
  const { limit, cursor } = request.query;
  const options: ListOptions = {};
  if (limit !== undefined) {
    const n = /^\d+$/.test(limit) ? Number(limit) : 0;
    if (n < 1 || n > 100) return problem(400, 'bad_request', 'limit must be from 1 to 100');
    options.limit = n;
  }
  if (cursor !== undefined) options.cursor = cursor;
  try {
    return json(200, await read(options));
  } catch (error) {
    if (error instanceof RangeError) return problem(400, 'bad_request', 'cursor is not valid');
    throw error;
  }
}

/**
 * The revision the caller read: `given` (from the body, or the query for
 * DELETE), else an `If-Match` header holding the number. Undefined when
 * neither is sent; a malformed one is 400.
 */
export function optionalRevision(
  request: AdminRequest,
  given: unknown
): number | undefined | AdminResponse {
  if (given !== undefined) {
    const rev = typeof given === 'string' && /^\d+$/.test(given) ? Number(given) : given;
    if (typeof rev === 'number' && Number.isSafeInteger(rev) && rev >= 0) return rev;
    return problem(400, 'bad_request', 'rev must be a whole number');
  }
  const header = request.headers['if-match'];
  if (header === undefined) return undefined;
  const match = /^(?:W\/)?(?:"(\d+)"|(\d+))$/.exec(header.trim());
  if (match === null) return problem(400, 'bad_request', 'If-Match must hold a rev');
  return Number(match[1] ?? match[2]);
}

/** As {@link optionalRevision}, with a missing revision 428. */
export function revisionOf(request: AdminRequest, given: unknown): number | AdminResponse {
  const rev = optionalRevision(request, given);
  if (rev !== undefined) return rev;
  return problem(428, 'rev_required', 'send the rev you read, as rev or If-Match');
}

/** Runs `write` for an editor, else 403: terms and redirects are editors' to change. */
export function forEditors(
  actor: Actor,
  write: () => Promise<AdminResponse>
): Promise<AdminResponse> {
  return actor.role === 'editor'
    ? write()
    : Promise.resolve(storeError({ ok: false, error: 'forbidden' }));
}

export function refused(field: string, message: string): Issue {
  return { path: [field], message: `${field} ${message}` };
}

export function invalid(issues: Issue[]): AdminResponse {
  return json(422, { error: 'invalid', issues });
}
