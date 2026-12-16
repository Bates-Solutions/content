import type { StoreError, StoreResult } from '@bates-solutions/content-dynamodb';
import { type AdminResponse, json } from './http.js';

type StoreFailure = Extract<StoreResult<unknown>, { ok: false }>;

/** The HTTP status for each store and workflow error. */
export const ERROR_STATUS: Readonly<Record<StoreError | 'invalid' | 'term_missing', number>> = {
  not_found: 404,
  conflict: 409,
  exists: 409,
  slug_taken: 409,
  in_use: 409,
  has_children: 409,
  forbidden: 403,
  invalid_transition: 422,
  invalid_schedule: 422,
  parent_missing: 422,
  parent_cycle: 422,
  too_deep: 422,
  self: 422,
  loop: 422,
  too_long: 422,
  too_many: 422,
  invalid: 422,
  term_missing: 422,
};

/** A failed store result as a response: `{ error }`, plus `issues` or `missing` when it has them. */
export function storeError(failure: StoreFailure): AdminResponse {
  const status = ERROR_STATUS[failure.error];
  if (failure.error === 'invalid')
    return json(status, { error: 'invalid', issues: failure.issues });
  if (failure.error === 'term_missing') {
    return json(status, { error: 'term_missing', missing: failure.missing });
  }
  return json(status, { error: failure.error });
}
