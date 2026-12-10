import { describe, expect, it } from 'vitest';
import {
  type CategoryNode,
  MAX_CATEGORY_DEPTH,
  categoryAncestors,
  checkCategoryParent,
} from '../taxonomy.js';

/** A tree from `child: parent` pairs; `null` marks a top-level category. */
function tree(edges: Record<string, string | null>): (id: string) => CategoryNode | undefined {
  return (id) => {
    const parent = edges[id];
    if (parent === undefined) return undefined;
    return parent === null ? {} : { parentId: parent };
  };
}

/** A chain c1 (top) → c2 → … → c<n>. */
function chain(n: number): Record<string, string | null> {
  const edges: Record<string, string | null> = { c1: null };
  for (let i = 2; i <= n; i++) edges[`c${String(i)}`] = `c${String(i - 1)}`;
  return edges;
}

describe('categoryAncestors', () => {
  it('lists the ancestors nearest first', () => {
    const lookup = tree({ news: null, local: 'news', city: 'local' });
    expect(categoryAncestors(lookup, 'city')).toStrictEqual(['local', 'news']);
    expect(categoryAncestors(lookup, 'news')).toStrictEqual([]);
  });

  it('stops at a missing parent, keeping it', () => {
    expect(categoryAncestors(tree({ a: 'gone' }), 'a')).toStrictEqual(['gone']);
  });

  it('returns nothing for an unknown category', () => {
    expect(categoryAncestors(tree({}), 'x')).toStrictEqual([]);
  });

  it('stops at a cycle instead of looping', () => {
    expect(categoryAncestors(tree({ a: 'b', b: 'c', c: 'a' }), 'a')).toStrictEqual(['b', 'c']);
    expect(categoryAncestors(tree({ a: 'b', b: 'c', c: 'b' }), 'a')).toStrictEqual(['b', 'c']);
  });

  it('stops after the depth limit on a chain longer than allowed', () => {
    const ancestors = categoryAncestors(tree(chain(20)), 'c20');
    expect(ancestors).toHaveLength(MAX_CATEGORY_DEPTH);
    expect(ancestors[0]).toBe('c19');
  });
});

describe('checkCategoryParent', () => {
  const lookup = tree({ news: null, local: 'news', city: 'local', other: null });

  it('allows a top-level category and a valid move', async () => {
    expect(await checkCategoryParent(lookup, 'city', undefined)).toBe('ok');
    expect(await checkCategoryParent(lookup, 'city', 'other')).toBe('ok');
    expect(await checkCategoryParent(lookup, 'new', 'city')).toBe('ok');
  });

  it('refuses a category as its own parent', async () => {
    expect(await checkCategoryParent(lookup, 'news', 'news')).toBe('self');
  });

  it('refuses a move under its own descendant', async () => {
    expect(await checkCategoryParent(lookup, 'news', 'city')).toBe('cycle');
    expect(await checkCategoryParent(lookup, 'news', 'local')).toBe('cycle');
  });

  it('refuses a parent that is missing, or has a missing ancestor', async () => {
    expect(await checkCategoryParent(lookup, 'x', 'gone')).toBe('missing_parent');
    expect(await checkCategoryParent(tree({ a: 'gone' }), 'x', 'a')).toBe('missing_parent');
  });

  it('allows the deepest level and refuses one deeper', async () => {
    const deep = tree(chain(MAX_CATEGORY_DEPTH));
    const last = `c${String(MAX_CATEGORY_DEPTH)}`;
    const beforeLast = `c${String(MAX_CATEGORY_DEPTH - 1)}`;
    expect(await checkCategoryParent(deep, 'new', beforeLast)).toBe('ok');
    expect(await checkCategoryParent(deep, 'new', last)).toBe('too_deep');
  });

  it('counts the subtree that moves with the category', async () => {
    const deep = tree(chain(MAX_CATEGORY_DEPTH - 2));
    const last = `c${String(MAX_CATEGORY_DEPTH - 2)}`;
    expect(await checkCategoryParent(deep, 'moved', last, 2)).toBe('ok');
    expect(await checkCategoryParent(deep, 'moved', last, 3)).toBe('too_deep');
    expect(await checkCategoryParent(deep, 'moved', undefined, MAX_CATEGORY_DEPTH)).toBe('ok');
    expect(await checkCategoryParent(deep, 'moved', undefined, MAX_CATEGORY_DEPTH + 1)).toBe(
      'too_deep'
    );
  });

  it.each([0, -1, 1.5, Number.NaN])('throws on a subtreeHeight of %d', async (height) => {
    await expect(checkCategoryParent(lookup, 'new', 'city', height)).rejects.toThrow(RangeError);
  });

  it('reports a cycle or a missing parent before depth', async () => {
    // r → c1 → c2: moving r under c1 with a tall subtree is a cycle first.
    const small = tree({ r: null, c1: 'r', c2: 'c1' });
    expect(await checkCategoryParent(small, 'r', 'c1', MAX_CATEGORY_DEPTH)).toBe('cycle');
    expect(await checkCategoryParent(small, 'r', 'c2', 3)).toBe('cycle');
    expect(await checkCategoryParent(small, 'r', 'nope', MAX_CATEGORY_DEPTH)).toBe(
      'missing_parent'
    );
  });

  it('ends on a cycle above the new parent that does not include the category', async () => {
    expect(await checkCategoryParent(tree({ a: 'b', b: 'a' }), 'x', 'a')).toBe('too_deep');
  });

  it('reads at most MAX_CATEGORY_DEPTH parents, even on a cycle above', async () => {
    const cyclic = tree({ a: 'b', b: 'a' });
    let reads = 0;
    const counting = (id: string) => {
      reads += 1;
      return cyclic(id);
    };
    expect(await checkCategoryParent(counting, 'x', 'a')).toBe('too_deep');
    expect(reads).toBe(MAX_CATEGORY_DEPTH);
  });

  it('works with an async lookup', async () => {
    const asyncLookup = (id: string) => Promise.resolve(lookup(id));
    expect(await checkCategoryParent(asyncLookup, 'news', 'city')).toBe('cycle');
    expect(await checkCategoryParent(asyncLookup, 'city', 'other')).toBe('ok');
  });
});
