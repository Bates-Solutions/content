import type { ContentStatus } from './schemas.js';
import { requireUtcTimestamp, toUtcTimestamp } from './time.js';

/**
 * Editorial roles, from least to most trusted, following WordPress:
 * - `contributor` writes drafts and submits them for review; never publishes.
 * - `author` publishes, schedules and archives their own items.
 * - `editor` does anything to anyone's items, and returns submissions.
 */
export const EDITORIAL_ROLES = ['contributor', 'author', 'editor'] as const;
export type EditorialRole = (typeof EDITORIAL_ROLES)[number];

/** A signed-in person acting on an item. `authorId` is matched against the item's `ownerId`. */
export interface Actor {
  authorId: string;
  role: EditorialRole;
}

export type WorkflowAction =
  | { type: 'submit' }
  | { type: 'return' }
  | { type: 'schedule'; at: string }
  | { type: 'unschedule' }
  | { type: 'publish' }
  | { type: 'unpublish' }
  | { type: 'archive' }
  | { type: 'restore' };

/**
 * The workflow fields of an article or page; `transition` reads and returns
 * only these. A returned state is complete: write every field in
 * {@link WORKFLOW_FIELDS}, removing the ones it leaves out. Merging it into the
 * stored item would keep a stale `scheduledFor` after an unschedule.
 */
export interface WorkflowState {
  status: ContentStatus;
  ownerId: string;
  scheduledFor?: string | undefined;
  publishedAt?: string | undefined;
}

export const WORKFLOW_FIELDS = ['status', 'ownerId', 'scheduledFor', 'publishedAt'] as const;

export type WorkflowError =
  /** The action can't start from the item's current status. */
  | 'invalid_transition'
  /** The actor's role, or ownership, doesn't allow the action. */
  | 'forbidden'
  /** A schedule time that isn't an ISO timestamp with an offset, or isn't in the future. */
  | 'invalid_schedule';

export type WorkflowResult =
  { ok: true; state: WorkflowState } | { ok: false; error: WorkflowError };

type Rule = {
  from: readonly ContentStatus[];
  /** Least role that may act on its own item. */
  own: EditorialRole;
  /** Least role that may act on someone else's item; undefined means nobody. */
  others: EditorialRole | undefined;
};

const RULES: Record<WorkflowAction['type'], Rule> = {
  submit: { from: ['draft'], own: 'contributor', others: 'editor' },
  // An editor sends someone's submission back; anyone withdraws their own.
  return: { from: ['in_review'], own: 'contributor', others: 'editor' },
  schedule: { from: ['draft', 'in_review'], own: 'author', others: 'editor' },
  unschedule: { from: ['scheduled'], own: 'author', others: 'editor' },
  publish: { from: ['draft', 'in_review', 'scheduled'], own: 'author', others: 'editor' },
  unpublish: { from: ['published'], own: 'author', others: 'editor' },
  archive: {
    from: ['draft', 'in_review', 'scheduled', 'published'],
    own: 'author',
    others: 'editor',
  },
  restore: { from: ['archived'], own: 'author', others: 'editor' },
};

const RANK: Record<EditorialRole, number> = { contributor: 0, author: 1, editor: 2 };

/** True when `actor` may take `action` on `state`, ignoring whether the status allows it. */
export function canAct(
  actor: Actor,
  action: WorkflowAction['type'],
  state: WorkflowState
): boolean {
  const rule = RULES[action];
  const needed = actor.authorId === state.ownerId ? rule.own : rule.others;
  return needed !== undefined && RANK[actor.role] >= RANK[needed];
}

/** The actions `actor` can take on `state` right now, for showing buttons. */
export function availableActions(actor: Actor, state: WorkflowState): WorkflowAction['type'][] {
  return (Object.keys(RULES) as WorkflowAction['type'][]).filter(
    (action) => RULES[action].from.includes(state.status) && canAct(actor, action, state)
  );
}

/**
 * Applies one editorial action. Pure: returns the new workflow fields, or why
 * the action was refused, and changes nothing. `now` is an ISO timestamp with
 * an offset from the caller, so tests and replays are deterministic; anything
 * else throws a RangeError. Times are stored in UTC.
 */
export function transition(
  state: WorkflowState,
  action: WorkflowAction,
  actor: Actor,
  now: string
): WorkflowResult {
  const nowUtc = requireUtcTimestamp(now, 'now');
  if (!RULES[action.type].from.includes(state.status)) {
    return { ok: false, error: 'invalid_transition' };
  }
  if (!canAct(actor, action.type, state)) return { ok: false, error: 'forbidden' };

  // No undefined keys in the result: hosts store it as is.
  const base: Omit<WorkflowState, 'status'> =
    state.publishedAt === undefined
      ? { ownerId: state.ownerId }
      : { ownerId: state.ownerId, publishedAt: state.publishedAt };
  switch (action.type) {
    case 'submit':
      return ok({ ...base, status: 'in_review' });
    case 'return':
    case 'unschedule':
    case 'unpublish':
    case 'restore':
      return ok({ ...base, status: 'draft' });
    case 'archive':
      return ok({ ...base, status: 'archived' });
    case 'publish':
      return ok({ ...base, status: 'published', publishedAt: state.publishedAt ?? nowUtc });
    case 'schedule': {
      const at = toUtcTimestamp(action.at);
      // Both are UTC ISO strings of the same shape, so they compare as text.
      if (at === undefined || at <= nowUtc) return { ok: false, error: 'invalid_schedule' };
      return ok({ ...base, status: 'scheduled', scheduledFor: at });
    }
  }
}

/**
 * Publishes a scheduled item whose time has come; the scheduled-publish runner
 * calls it with no actor. Returns null when the item isn't due, so the runner
 * skips it. A first publish is dated at its scheduled time; an item published
 * before keeps its original date, as with `publish`. `now` must be an ISO
 * timestamp with an offset, or it throws a RangeError rather than publish
 * everything.
 */
export function publishIfDue(state: WorkflowState, now: string): WorkflowState | null {
  const nowUtc = requireUtcTimestamp(now, 'now');
  if (state.status !== 'scheduled' || state.scheduledFor === undefined) return null;
  const due = toUtcTimestamp(state.scheduledFor);
  if (due === undefined || due > nowUtc) return null;
  return {
    ownerId: state.ownerId,
    status: 'published',
    publishedAt: state.publishedAt ?? due,
  };
}

/** A way a set of workflow fields can't be reached through {@link transition}. */
export interface WorkflowStateIssue {
  path: ['publishedAt' | 'scheduledFor'];
  message: string;
}

/**
 * Checks that workflow fields written directly, as by an import, are a state
 * the workflow could have reached:
 *
 * - `published` has a `publishedAt`;
 * - `scheduled` has a `scheduledFor`, and any `publishedAt` (from an earlier
 *   publish) is no later than it;
 * - no other status has a `scheduledFor`;
 * - with `now`, no `publishedAt` is after it: an item still to come is
 *   `scheduled`, not published ahead of time.
 *
 * A `draft`, `in_review` or `archived` item may keep a `publishedAt`, as after
 * an unpublish or an archive. Timestamps that don't parse are left to the
 * item's schema. `now` must be an ISO timestamp with an offset, or it throws a
 * RangeError. Returns no issues for a valid state.
 */
export function checkWorkflowState(state: WorkflowState, now?: string): WorkflowStateIssue[] {
  const nowUtc = now === undefined ? undefined : requireUtcTimestamp(now, 'now');
  const issues: WorkflowStateIssue[] = [];
  if (state.status === 'published' && state.publishedAt === undefined) {
    issues.push({ path: ['publishedAt'], message: 'A published item needs publishedAt' });
  }
  if (state.status === 'scheduled') {
    if (state.scheduledFor === undefined) {
      issues.push({ path: ['scheduledFor'], message: 'A scheduled item needs scheduledFor' });
    } else if (state.publishedAt !== undefined) {
      const due = toUtcTimestamp(state.scheduledFor);
      const published = toUtcTimestamp(state.publishedAt);
      if (due !== undefined && published !== undefined && published > due) {
        issues.push({
          path: ['publishedAt'],
          message: "A scheduled item's publishedAt can't be after its scheduledFor",
        });
      }
    }
  } else if (state.scheduledFor !== undefined) {
    issues.push({ path: ['scheduledFor'], message: 'Only a scheduled item has scheduledFor' });
  }
  const published = state.publishedAt === undefined ? undefined : toUtcTimestamp(state.publishedAt);
  if (nowUtc !== undefined && published !== undefined && published > nowUtc) {
    issues.push({
      path: ['publishedAt'],
      message: "publishedAt can't be after now: import an item still to come as scheduled",
    });
  }
  return issues;
}

function ok(state: WorkflowState): WorkflowResult {
  return { ok: true, state };
}
