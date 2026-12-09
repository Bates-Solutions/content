import type { ContentStatus } from './schemas.js';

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

/** The workflow fields of an article or page; `transition` reads and returns only these. */
export interface WorkflowState {
  status: ContentStatus;
  ownerId: string;
  scheduledFor?: string;
  publishedAt?: string;
}

export type WorkflowError =
  /** The action can't start from the item's current status. */
  | 'invalid_transition'
  /** The actor's role, or ownership, doesn't allow the action. */
  | 'forbidden'
  /** A schedule time that isn't a valid timestamp, or isn't in the future. */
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
 * the action was refused, and changes nothing. `now` is an ISO timestamp from
 * the caller, so tests and replays are deterministic.
 */
export function transition(
  state: WorkflowState,
  action: WorkflowAction,
  actor: Actor,
  now: string
): WorkflowResult {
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
      return ok({ ...base, status: 'published', publishedAt: state.publishedAt ?? now });
    case 'schedule': {
      const at = Date.parse(action.at);
      if (Number.isNaN(at) || at <= Date.parse(now))
        return { ok: false, error: 'invalid_schedule' };
      return ok({ ...base, status: 'scheduled', scheduledFor: new Date(at).toISOString() });
    }
  }
}

/**
 * Publishes a scheduled item whose time has come; the scheduled-publish runner
 * calls it with no actor. Returns null when the item isn't due, so the runner
 * skips it.
 */
export function publishIfDue(state: WorkflowState, now: string): WorkflowState | null {
  if (state.status !== 'scheduled' || state.scheduledFor === undefined) return null;
  if (Date.parse(state.scheduledFor) > Date.parse(now)) return null;
  return {
    ownerId: state.ownerId,
    status: 'published',
    publishedAt: state.publishedAt ?? state.scheduledFor,
  };
}

function ok(state: WorkflowState): WorkflowResult {
  return { ok: true, state };
}
