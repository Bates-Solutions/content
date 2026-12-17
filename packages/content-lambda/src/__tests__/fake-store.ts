import {
  type Article,
  type Page,
  type WorkflowState,
  articleSchema,
  pageSchema,
  transition,
} from '@bates-solutions/content-core';
import type { ContentStore, StoreResult, Stored } from '@bates-solutions/content-dynamodb';

type Item = Article | Page;
type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown; error?: unknown } };

/**
 * An in-memory stand-in for the article and page repositories, with the
 * store's revision checks, schema parsing and real workflow transitions.
 * Enough to drive the admin API without DynamoDB.
 */
function fakeRepo(schema: Schema) {
  const items = new Map<string, Stored<Item>>();

  function parse(value: unknown): StoreResult<Item> {
    const result = schema.safeParse(value);
    if (result.success) return { ok: true, value: result.data as Item };
    const { issues } = result.error as { issues: { path: PropertyKey[]; message: string }[] };
    return {
      ok: false,
      error: 'invalid',
      issues: issues.map(({ path, message }) => ({ path, message })),
    };
  }

  function at(id: string, rev: number): StoreResult<Stored<Item>> {
    const found = items.get(id);
    if (found === undefined) return { ok: false, error: 'not_found' };
    if (found.rev !== rev) return { ok: false, error: 'conflict' };
    return { ok: true, value: found };
  }

  return {
    items,
    create(input: Record<string, unknown>, now: string) {
      if (items.has(input['id'] as string)) return Promise.resolve({ ok: false, error: 'exists' });
      const parsed = parse({ ...input, status: 'draft', createdAt: now, updatedAt: now });
      if (!parsed.ok) return Promise.resolve(parsed);
      const stored = { item: parsed.value, rev: 1 };
      items.set(stored.item.id, stored);
      return Promise.resolve({ ok: true, value: stored });
    },
    get(id: string) {
      return Promise.resolve(items.get(id));
    },
    update(id: string, rev: number, changes: Record<string, unknown>, now: string) {
      const found = at(id, rev);
      if (!found.ok) return Promise.resolve(found);
      const merged: Record<string, unknown> = { ...found.value.item, ...changes, updatedAt: now };
      for (const [key, value] of Object.entries(merged)) {
        if (value === undefined) Reflect.deleteProperty(merged, key);
      }
      const parsed = parse(merged);
      if (!parsed.ok) return Promise.resolve(parsed);
      const stored = { item: parsed.value, rev: rev + 1 };
      items.set(id, stored);
      return Promise.resolve({ ok: true, value: stored });
    },
    act(id: string, rev: number, action: never, actor: never, now: string) {
      const found = at(id, rev);
      if (!found.ok) return Promise.resolve(found);
      const { item } = found.value;
      const state: WorkflowState = { status: item.status, ownerId: item.ownerId };
      if (item.publishedAt !== undefined) state.publishedAt = item.publishedAt;
      if (item.scheduledFor !== undefined) state.scheduledFor = item.scheduledFor;
      const result = transition(state, action, actor, now);
      if (!result.ok) return Promise.resolve({ ok: false, error: result.error });
      const next = { ...item, updatedAt: now } as Record<string, unknown>;
      Reflect.deleteProperty(next, 'scheduledFor');
      Reflect.deleteProperty(next, 'publishedAt');
      const stored = { item: { ...next, ...result.state } as Item, rev: rev + 1 };
      items.set(id, stored);
      return Promise.resolve({ ok: true, value: stored });
    },
    remove(id: string, rev: number) {
      const found = at(id, rev);
      if (!found.ok) return Promise.resolve(found);
      items.delete(id);
      return Promise.resolve({ ok: true, value: null });
    },
    list(status: string, options: { limit?: number; cursor?: string } = {}) {
      if (options.cursor !== undefined && options.cursor !== 'next') {
        return Promise.reject(new RangeError('cursor is not from this list'));
      }
      const matching = [...items.values()].filter(({ item }) => item.status === status);
      return Promise.resolve({ items: matching.slice(0, options.limit ?? 20) });
    },
  };
}

export type FakeRepo = ReturnType<typeof fakeRepo>;

export function fakeStore(): {
  store: Pick<ContentStore, 'articles' | 'pages'>;
  articles: FakeRepo;
  pages: FakeRepo;
} {
  const articles = fakeRepo(articleSchema);
  const pages = fakeRepo(pageSchema);
  return {
    store: { articles, pages } as unknown as Pick<ContentStore, 'articles' | 'pages'>,
    articles,
    pages,
  };
}
