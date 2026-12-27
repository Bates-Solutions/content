import {
  type Article,
  type Page,
  type WorkflowState,
  articleSchema,
  authorSchema,
  categorySchema,
  pageSchema,
  redirectSchema,
  tagSchema,
  transition,
} from '@bates-solutions/content-core';
import type { ContentStore, StoreResult, Stored } from '@bates-solutions/content-dynamodb';

type Item = Article | Page;
type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown; error?: unknown } };

function parser<T>(schema: Schema): (value: unknown) => StoreResult<T> {
  return (value) => {
    const result = schema.safeParse(value);
    if (result.success) return { ok: true, value: result.data as T };
    const { issues } = result.error as { issues: { path: PropertyKey[]; message: string }[] };
    return {
      ok: false,
      error: 'invalid',
      issues: issues.map(({ path, message }) => ({ path, message })),
    };
  };
}

/** A copy of `value` without its undefined fields, as a stored record has. */
function compact(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
}

/** Fields a content change leaves as they are. */
const MANAGED = ['status', 'scheduledFor', 'publishedAt', 'ownerId', 'createdAt'] as const;

/**
 * An in-memory stand-in for the article and page repositories, with the
 * store's revision checks, schema parsing, real workflow transitions and
 * every version a content change replaces. Enough to drive the admin API
 * without DynamoDB.
 */
function fakeRepo(schema: Schema) {
  const items = new Map<string, Stored<Item>>();
  const versions = new Map<string, Stored<Item>[]>();
  let saves = 0;
  const working = new Map<
    string,
    {
      changes: Record<string, unknown>;
      baseRev: number;
      savedAt: string;
      savedBy: string;
      saveId: string;
    }
  >();
  const parse = parser<Item>(schema);

  /** Writes `base`'s content over the item at `found`, keeping the version it replaces. */
  function rewrite(found: Stored<Item>, base: Record<string, unknown>, now: string) {
    const next: Record<string, unknown> = { ...base, id: found.item.id, updatedAt: now };
    for (const field of MANAGED) next[field] = found.item[field];
    const parsed = parse(compact(next));
    if (!parsed.ok) return Promise.resolve(parsed);
    const stored = { item: parsed.value, rev: found.rev + 1 };
    versions.set(found.item.id, [found, ...(versions.get(found.item.id) ?? [])]);
    items.set(found.item.id, stored);
    return Promise.resolve({ ok: true, value: stored });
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
      return rewrite(found.value, { ...found.value.item, ...changes }, now);
    },
    history(id: string, options: { limit?: number; cursor?: string } = {}) {
      if (options.cursor !== undefined && options.cursor !== 'next') {
        return Promise.reject(new RangeError('cursor is not from this list'));
      }
      const kept = (versions.get(id) ?? []).map(({ item, rev }) => ({
        rev,
        updatedAt: item.updatedAt,
        title: item.title,
        slug: item.slug,
        status: item.status,
      }));
      return Promise.resolve({ items: kept.slice(0, options.limit ?? 20) });
    },
    getWorking(id: string) {
      return Promise.resolve(items.has(id) ? working.get(id) : undefined);
    },
    saveWorking(
      id: string,
      rev: number,
      changes: Record<string, unknown>,
      savedBy: string,
      now: string
    ) {
      if (!items.has(id)) return Promise.resolve({ ok: false, error: 'not_found' });
      const saveId = `save-${String(++saves)}`;
      const copy = { changes: { ...changes }, baseRev: rev, savedAt: now, savedBy, saveId };
      working.set(id, copy);
      return Promise.resolve({ ok: true, value: copy });
    },
    discardWorking(id: string, saveId?: string) {
      const copy = working.get(id);
      if (saveId !== undefined && copy !== undefined && copy.saveId !== saveId)
        return Promise.resolve({ ok: false, error: 'conflict' });
      working.delete(id);
      return Promise.resolve({ ok: true, value: null });
    },
    async applyWorking(id: string, rev: number, now: string, saveId?: string) {
      const found = at(id, rev);
      if (!found.ok) return found;
      const copy = working.get(id);
      if (copy === undefined) return { ok: false, error: 'not_found' };
      if (copy.baseRev !== rev) return { ok: false, error: 'conflict' };
      if (saveId !== undefined && copy.saveId !== saveId) return { ok: false, error: 'conflict' };
      const changes = Object.fromEntries(
        Object.entries(copy.changes).map(([k, v]) => [k, v ?? undefined])
      );
      const result = await rewrite(found.value, { ...found.value.item, ...changes }, now);
      if (result.ok) working.delete(id);
      return result;
    },
    historyAt(id: string, rev: number) {
      return Promise.resolve(versions.get(id)?.find((v) => v.rev === rev));
    },
    restore(id: string, rev: number, from: number, now: string) {
      const found = at(id, rev);
      if (!found.ok) return Promise.resolve(found);
      const version = versions.get(id)?.find((v) => v.rev === from);
      if (version === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
      return rewrite(found.value, version.item, now);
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
      versions.delete(id);
      working.delete(id);
      return Promise.resolve({ ok: true, value: null });
    },
    list(status: string | readonly string[], options: { limit?: number; cursor?: string } = {}) {
      if (options.cursor !== undefined && options.cursor !== 'next') {
        return Promise.reject(new RangeError('cursor is not from this list'));
      }
      const statuses = typeof status === 'string' ? [status] : status;
      const matching = [...items.values()].filter(({ item }) => statuses.includes(item.status));
      return Promise.resolve({ items: matching.slice(0, options.limit ?? 20) });
    },
    listByAuthor(
      authorId: string,
      options: { limit?: number; cursor?: string; statuses?: readonly string[] | undefined } = {}
    ) {
      if (options.cursor !== undefined && options.cursor !== 'next') {
        return Promise.reject(new RangeError('cursor is not from this list'));
      }
      const matching = [...items.values()].filter(
        ({ item }) =>
          'authorIds' in item &&
          item.authorIds.includes(authorId) &&
          (options.statuses?.includes(item.status) ?? true)
      );
      return Promise.resolve({ items: matching.slice(0, options.limit ?? 20) });
    },
  };
}

type Term = { id: string; slug: string; name: string; parentId?: string };

/**
 * Categories, tags or authors in memory: revision checks, unique ids and
 * slugs, and schema parsing. No tree or reference checks: tests that need
 * those errors stub the method.
 */
function fakeTerms(schema: Schema) {
  const terms = new Map<string, Stored<Term>>();
  const parse = parser<Term>(schema);
  const page = (all: Stored<Term>[], options: { limit?: number; cursor?: string }) => {
    if (options.cursor !== undefined && options.cursor !== 'next') {
      return Promise.reject(new RangeError('cursor is not from this list'));
    }
    const sorted = all.sort((a, b) => a.item.name.localeCompare(b.item.name));
    return Promise.resolve({ items: sorted.slice(0, options.limit ?? 20) });
  };
  const slugTaken = (slug: string, id: string) =>
    [...terms.values()].some(({ item }) => item.slug === slug && item.id !== id);

  return {
    terms,
    create(input: Record<string, unknown>) {
      const parsed = parse(input);
      if (!parsed.ok) return Promise.resolve(parsed);
      const term = parsed.value;
      if (terms.has(term.id)) return Promise.resolve({ ok: false, error: 'exists' });
      if (slugTaken(term.slug, term.id)) return Promise.resolve({ ok: false, error: 'slug_taken' });
      const stored = { item: term, rev: 1 };
      terms.set(term.id, stored);
      return Promise.resolve({ ok: true, value: stored });
    },
    get(id: string) {
      return Promise.resolve(terms.get(id));
    },
    update(id: string, rev: number, changes: Record<string, unknown>) {
      const found = terms.get(id);
      if (found === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
      if (found.rev !== rev) return Promise.resolve({ ok: false, error: 'conflict' });
      const parsed = parse(compact({ ...found.item, ...changes, id }));
      if (!parsed.ok) return Promise.resolve(parsed);
      if (slugTaken(parsed.value.slug, id)) {
        return Promise.resolve({ ok: false, error: 'slug_taken' });
      }
      const stored = { item: parsed.value, rev: rev + 1 };
      terms.set(id, stored);
      return Promise.resolve({ ok: true, value: stored });
    },
    remove(id: string, rev: number) {
      const found = terms.get(id);
      if (found === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
      if (found.rev !== rev) return Promise.resolve({ ok: false, error: 'conflict' });
      terms.delete(id);
      return Promise.resolve({ ok: true, value: null });
    },
    list(options: { limit?: number; cursor?: string } = {}) {
      return page([...terms.values()], options);
    },
    children(parentId: string | undefined, options: { limit?: number; cursor?: string } = {}) {
      return page(
        [...terms.values()].filter(({ item }) => item.parentId === parentId),
        options
      );
    },
  };
}

type Redirect = { from: string; to: string; status: number };

/** Redirects in memory, with put's `rev` checks. No chain collapsing: the integration tests cover it. */
function fakeRedirects() {
  const redirects = new Map<string, Stored<Redirect>>();
  const parse = parser<Redirect>(redirectSchema);
  return {
    redirects,
    put(
      input: { from: string; to: string; status?: number },
      now: string,
      options: { rev?: number | 'new' } = {}
    ) {
      const parsed = parse({ ...input, createdAt: now, updatedAt: now });
      if (!parsed.ok) return Promise.resolve(parsed);
      const current = redirects.get(parsed.value.from);
      const { rev } = options;
      if (rev === 'new' && current !== undefined) {
        return Promise.resolve({ ok: false, error: 'exists' });
      }
      if (typeof rev === 'number') {
        if (current === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
        if (current.rev !== rev) return Promise.resolve({ ok: false, error: 'conflict' });
      }
      const stored = { item: parsed.value, rev: (current?.rev ?? 0) + 1 };
      redirects.set(parsed.value.from, stored);
      return Promise.resolve({ ok: true, value: { ...stored, remaining: false } });
    },
    get(path: string) {
      return Promise.resolve(redirects.get(path));
    },
    remove(from: string, rev: number) {
      const found = redirects.get(from);
      if (found === undefined) return Promise.resolve({ ok: false, error: 'not_found' });
      if (found.rev !== rev) return Promise.resolve({ ok: false, error: 'conflict' });
      redirects.delete(from);
      return Promise.resolve({ ok: true, value: null });
    },
    list(options: { limit?: number; cursor?: string } = {}) {
      if (options.cursor !== undefined && options.cursor !== 'next') {
        return Promise.reject(new RangeError('cursor is not from this list'));
      }
      return Promise.resolve({ items: [...redirects.values()].slice(0, options.limit ?? 20) });
    },
  };
}

export type FakeRepo = ReturnType<typeof fakeRepo>;
export type FakeTerms = ReturnType<typeof fakeTerms>;
export type FakeRedirects = ReturnType<typeof fakeRedirects>;

export function fakeStore(): {
  store: ContentStore;
  articles: FakeRepo;
  pages: FakeRepo;
  categories: FakeTerms;
  tags: FakeTerms;
  authors: FakeTerms;
  redirects: FakeRedirects;
} {
  const repos = {
    articles: fakeRepo(articleSchema),
    pages: fakeRepo(pageSchema),
    categories: fakeTerms(categorySchema),
    tags: fakeTerms(tagSchema),
    authors: fakeTerms(authorSchema),
    redirects: fakeRedirects(),
  };
  return { store: repos as unknown as ContentStore, ...repos };
}
