import { describe, expect, it } from 'vitest';
import {
  type Actor,
  type WorkflowState,
  availableActions,
  checkWorkflowState,
  publishIfDue,
  transition,
} from '../workflow.js';

const NOW = '2026-12-09T12:00:00.000Z';
const LATER = '2026-12-10T08:00:00.000Z';

const contributor: Actor = { authorId: 'a-1', role: 'contributor' };
const author: Actor = { authorId: 'a-1', role: 'author' };
const otherAuthor: Actor = { authorId: 'a-2', role: 'author' };
const editor: Actor = { authorId: 'a-9', role: 'editor' };

const draft: WorkflowState = { status: 'draft', ownerId: 'a-1' };

describe('transition', () => {
  it('lets a contributor submit their own draft, but not publish it', () => {
    const submitted = transition(draft, { type: 'submit' }, contributor, NOW);
    expect(submitted).toStrictEqual({ ok: true, state: { status: 'in_review', ownerId: 'a-1' } });
    expect(transition(draft, { type: 'publish' }, contributor, NOW)).toStrictEqual({
      ok: false,
      error: 'forbidden',
    });
  });

  it('lets an author publish their own item and stamps the first publish time', () => {
    expect(transition(draft, { type: 'publish' }, author, NOW)).toStrictEqual({
      ok: true,
      state: { status: 'published', ownerId: 'a-1', publishedAt: NOW },
    });
  });

  it('keeps the original publish date through unpublish and republish', () => {
    const published: WorkflowState = { status: 'published', ownerId: 'a-1', publishedAt: NOW };
    const unpublished = transition(published, { type: 'unpublish' }, author, LATER);
    expect(unpublished).toStrictEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1', publishedAt: NOW },
    });
    if (!unpublished.ok) throw new Error('unreachable');
    const republished = transition(unpublished.state, { type: 'publish' }, author, LATER);
    expect(republished.ok && republished.state.publishedAt).toBe(NOW);
  });

  it("stops an author from touching someone else's item", () => {
    expect(transition(draft, { type: 'publish' }, otherAuthor, NOW)).toStrictEqual({
      ok: false,
      error: 'forbidden',
    });
  });

  it("lets an editor return someone else's submission", () => {
    const inReview: WorkflowState = { status: 'in_review', ownerId: 'a-1' };
    expect(transition(inReview, { type: 'return' }, editor, NOW)).toStrictEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
    expect(transition(inReview, { type: 'return' }, otherAuthor, NOW).ok).toBe(false);
    expect(transition(inReview, { type: 'return' }, contributor, NOW).ok).toBe(true);
  });

  it('refuses a move the status does not allow', () => {
    expect(transition(draft, { type: 'unpublish' }, editor, NOW)).toStrictEqual({
      ok: false,
      error: 'invalid_transition',
    });
    const archived: WorkflowState = { status: 'archived', ownerId: 'a-1' };
    expect(transition(archived, { type: 'publish' }, editor, NOW).ok).toBe(false);
    expect(transition(archived, { type: 'restore' }, editor, NOW)).toStrictEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
  });

  it('schedules for a future time, normalised to UTC', () => {
    expect(
      transition(draft, { type: 'schedule', at: '2026-12-10T00:00:00-08:00' }, author, NOW)
    ).toStrictEqual({
      ok: true,
      state: { status: 'scheduled', ownerId: 'a-1', scheduledFor: LATER },
    });
  });

  it.each(['not a date', 'Dec 10 2026', '2026-12-10T08:00', NOW, '2026-12-01T00:00:00.000Z'])(
    'refuses to schedule at %s',
    (at) => {
      expect(transition(draft, { type: 'schedule', at }, author, NOW)).toStrictEqual({
        ok: false,
        error: 'invalid_schedule',
      });
    }
  );

  it('clears the schedule on unschedule', () => {
    const scheduled: WorkflowState = { status: 'scheduled', ownerId: 'a-1', scheduledFor: LATER };
    expect(transition(scheduled, { type: 'unschedule' }, author, NOW)).toStrictEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
  });

  it('stores the publish time in UTC whatever offset now carries', () => {
    expect(
      transition(draft, { type: 'publish' }, author, '2026-12-09T04:00:00-08:00')
    ).toStrictEqual({ ok: true, state: { status: 'published', ownerId: 'a-1', publishedAt: NOW } });
  });

  it.each(['', 'yesterday', '2026-12-09T12:00'])('throws on a now of %j', (now) => {
    expect(() => transition(draft, { type: 'submit' }, author, now)).toThrow(RangeError);
  });
});

describe('availableActions', () => {
  it('offers a contributor only submit on their draft', () => {
    expect(availableActions(contributor, draft)).toStrictEqual(['submit']);
  });

  it('offers an author the publishing moves on their draft', () => {
    expect(availableActions(author, draft)).toStrictEqual([
      'submit',
      'schedule',
      'publish',
      'archive',
    ]);
  });

  it("offers an author nothing on someone else's item", () => {
    expect(availableActions(otherAuthor, draft)).toStrictEqual([]);
  });

  it('offers an editor return on a submission', () => {
    expect(availableActions(editor, { status: 'in_review', ownerId: 'a-1' })).toContain('return');
  });
});

describe('publishIfDue', () => {
  const scheduled: WorkflowState = { status: 'scheduled', ownerId: 'a-1', scheduledFor: LATER };

  it('skips an item that is not due yet', () => {
    expect(publishIfDue(scheduled, NOW)).toBeNull();
  });

  it('publishes a due item, dated at its scheduled time', () => {
    expect(publishIfDue(scheduled, '2026-12-10T08:05:00.000Z')).toStrictEqual({
      status: 'published',
      ownerId: 'a-1',
      publishedAt: LATER,
    });
  });

  it('skips anything not scheduled', () => {
    expect(publishIfDue(draft, LATER)).toBeNull();
  });

  it('keeps the original date of an item published before', () => {
    expect(publishIfDue({ ...scheduled, publishedAt: NOW }, LATER)).toStrictEqual({
      status: 'published',
      ownerId: 'a-1',
      publishedAt: NOW,
    });
  });

  it('throws on an invalid now instead of publishing everything', () => {
    expect(() => publishIfDue(scheduled, 'not a date')).toThrow(RangeError);
  });
});

describe('checkWorkflowState', () => {
  const owner = { ownerId: 'a-1' };

  it('accepts every state the workflow can reach', () => {
    const reachable: WorkflowState[] = [
      { ...owner, status: 'draft' },
      { ...owner, status: 'draft', publishedAt: NOW },
      { ...owner, status: 'in_review' },
      { ...owner, status: 'in_review', publishedAt: NOW },
      { ...owner, status: 'scheduled', scheduledFor: LATER },
      { ...owner, status: 'scheduled', scheduledFor: LATER, publishedAt: NOW },
      { ...owner, status: 'scheduled', scheduledFor: NOW, publishedAt: NOW },
      { ...owner, status: 'published', publishedAt: NOW },
      { ...owner, status: 'archived' },
      { ...owner, status: 'archived', publishedAt: NOW },
    ];
    for (const state of reachable) expect(checkWorkflowState(state)).toStrictEqual([]);
  });

  it('needs publishedAt on a published item', () => {
    expect(checkWorkflowState({ ...owner, status: 'published' })).toStrictEqual([
      { path: ['publishedAt'], message: 'A published item needs publishedAt' },
    ]);
  });

  it('needs scheduledFor on a scheduled item', () => {
    expect(checkWorkflowState({ ...owner, status: 'scheduled' })).toStrictEqual([
      { path: ['scheduledFor'], message: 'A scheduled item needs scheduledFor' },
    ]);
  });

  it('refuses scheduledFor on any other status', () => {
    for (const status of ['draft', 'in_review', 'published', 'archived'] as const) {
      const state: WorkflowState = { ...owner, status, scheduledFor: LATER, publishedAt: NOW };
      expect(checkWorkflowState(state)).toStrictEqual([
        { path: ['scheduledFor'], message: 'Only a scheduled item has scheduledFor' },
      ]);
    }
  });

  it('refuses a scheduled item published after its scheduled time, comparing in UTC', () => {
    expect(
      checkWorkflowState({ ...owner, status: 'scheduled', scheduledFor: NOW, publishedAt: LATER })
    ).toStrictEqual([
      {
        path: ['publishedAt'],
        message: "A scheduled item's publishedAt can't be after its scheduledFor",
      },
    ]);
    // 13:00+02:00 is 11:00Z, before NOW (12:00Z), though it sorts after it as text.
    expect(
      checkWorkflowState({
        ...owner,
        status: 'scheduled',
        scheduledFor: NOW,
        publishedAt: '2026-12-09T13:00:00+02:00',
      })
    ).toStrictEqual([]);
  });

  it('leaves timestamps that do not parse to the schema', () => {
    expect(
      checkWorkflowState({
        ...owner,
        status: 'scheduled',
        scheduledFor: 'soon',
        publishedAt: LATER,
      })
    ).toStrictEqual([]);
  });
});

describe('checkWorkflowState with now', () => {
  const owner = { ownerId: 'a-1' };
  const future = "publishedAt can't be after now: import an item still to come as scheduled";

  it('refuses a publishedAt after now, on any status', () => {
    for (const status of ['draft', 'published', 'archived'] as const) {
      expect(checkWorkflowState({ ...owner, status, publishedAt: LATER }, NOW)).toStrictEqual([
        { path: ['publishedAt'], message: future },
      ]);
    }
  });

  it('accepts a publishedAt at or before now, and a scheduledFor after it', () => {
    expect(
      checkWorkflowState({ ...owner, status: 'published', publishedAt: NOW }, NOW)
    ).toStrictEqual([]);
    expect(
      checkWorkflowState({ ...owner, status: 'scheduled', scheduledFor: LATER }, NOW)
    ).toStrictEqual([]);
  });

  it('compares in UTC, and throws on a now without an offset', () => {
    // 13:00+02:00 is 11:00Z, before NOW (12:00Z).
    expect(
      checkWorkflowState(
        { ...owner, status: 'published', publishedAt: '2026-12-09T13:00:00+02:00' },
        NOW
      )
    ).toStrictEqual([]);
    expect(() =>
      checkWorkflowState({ ...owner, status: 'published', publishedAt: NOW }, '2026-12-09T12:00')
    ).toThrow(RangeError);
  });
});
