import { describe, expect, it } from 'vitest';
import {
  type Actor,
  type WorkflowState,
  availableActions,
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
    expect(submitted).toEqual({ ok: true, state: { status: 'in_review', ownerId: 'a-1' } });
    expect(transition(draft, { type: 'publish' }, contributor, NOW)).toEqual({
      ok: false,
      error: 'forbidden',
    });
  });

  it('lets an author publish their own item and stamps the first publish time', () => {
    expect(transition(draft, { type: 'publish' }, author, NOW)).toEqual({
      ok: true,
      state: { status: 'published', ownerId: 'a-1', publishedAt: NOW },
    });
  });

  it('keeps the original publish date through unpublish and republish', () => {
    const published: WorkflowState = { status: 'published', ownerId: 'a-1', publishedAt: NOW };
    const unpublished = transition(published, { type: 'unpublish' }, author, LATER);
    expect(unpublished).toEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1', publishedAt: NOW },
    });
    if (!unpublished.ok) throw new Error('unreachable');
    const republished = transition(unpublished.state, { type: 'publish' }, author, LATER);
    expect(republished.ok && republished.state.publishedAt).toBe(NOW);
  });

  it("stops an author from touching someone else's item", () => {
    expect(transition(draft, { type: 'publish' }, otherAuthor, NOW)).toEqual({
      ok: false,
      error: 'forbidden',
    });
  });

  it("lets an editor return someone else's submission", () => {
    const inReview: WorkflowState = { status: 'in_review', ownerId: 'a-1' };
    expect(transition(inReview, { type: 'return' }, editor, NOW)).toEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
    expect(transition(inReview, { type: 'return' }, otherAuthor, NOW).ok).toBe(false);
    expect(transition(inReview, { type: 'return' }, contributor, NOW).ok).toBe(true);
  });

  it('refuses a move the status does not allow', () => {
    expect(transition(draft, { type: 'unpublish' }, editor, NOW)).toEqual({
      ok: false,
      error: 'invalid_transition',
    });
    const archived: WorkflowState = { status: 'archived', ownerId: 'a-1' };
    expect(transition(archived, { type: 'publish' }, editor, NOW).ok).toBe(false);
    expect(transition(archived, { type: 'restore' }, editor, NOW)).toEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
  });

  it('schedules for a future time, normalised to UTC', () => {
    expect(
      transition(draft, { type: 'schedule', at: '2026-12-10T00:00:00-08:00' }, author, NOW)
    ).toEqual({
      ok: true,
      state: { status: 'scheduled', ownerId: 'a-1', scheduledFor: LATER },
    });
  });

  it.each(['not a date', NOW, '2026-12-01T00:00:00.000Z'])('refuses to schedule at %s', (at) => {
    expect(transition(draft, { type: 'schedule', at }, author, NOW)).toEqual({
      ok: false,
      error: 'invalid_schedule',
    });
  });

  it('clears the schedule on unschedule', () => {
    const scheduled: WorkflowState = { status: 'scheduled', ownerId: 'a-1', scheduledFor: LATER };
    expect(transition(scheduled, { type: 'unschedule' }, author, NOW)).toEqual({
      ok: true,
      state: { status: 'draft', ownerId: 'a-1' },
    });
  });
});

describe('availableActions', () => {
  it('offers a contributor only submit on their draft', () => {
    expect(availableActions(contributor, draft)).toEqual(['submit']);
  });

  it('offers an author the publishing moves on their draft', () => {
    expect(availableActions(author, draft)).toEqual(['submit', 'schedule', 'publish', 'archive']);
  });

  it("offers an author nothing on someone else's item", () => {
    expect(availableActions(otherAuthor, draft)).toEqual([]);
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
    expect(publishIfDue(scheduled, '2026-12-10T08:05:00.000Z')).toEqual({
      status: 'published',
      ownerId: 'a-1',
      publishedAt: LATER,
    });
  });

  it('skips anything not scheduled', () => {
    expect(publishIfDue(draft, LATER)).toBeNull();
  });
});
