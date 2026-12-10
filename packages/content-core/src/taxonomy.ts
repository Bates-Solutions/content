/**
 * Deepest a category tree may go: a top-level category is depth 1. Breadcrumbs
 * and archive URLs grow with depth, and the store walks the chain on every
 * parent change, so the limit keeps both short.
 */
export const MAX_CATEGORY_DEPTH = 8;

/** The part of a category the tree rules read. */
export interface CategoryNode {
  parentId?: string | undefined;
}

/**
 * The ids above a category, nearest first: its parent, then that parent's
 * parent, up to the root. For breadcrumbs, from categories the host already
 * holds.
 *
 * Stops early, without throwing, at a parent `lookup` doesn't know, at a cycle,
 * or after {@link MAX_CATEGORY_DEPTH} steps, so a broken tree still renders.
 */
export function categoryAncestors(
  lookup: (id: string) => CategoryNode | undefined,
  id: string
): string[] {
  const ancestors: string[] = [];
  const seen = new Set([id]);
  let parentId = lookup(id)?.parentId;
  while (parentId !== undefined && ancestors.length < MAX_CATEGORY_DEPTH) {
    if (seen.has(parentId)) break;
    seen.add(parentId);
    ancestors.push(parentId);
    const parent = lookup(parentId);
    if (parent === undefined) break;
    parentId = parent.parentId;
  }
  return ancestors;
}

/**
 * The outcome of {@link checkCategoryParent}:
 *
 * - `ok`: the move keeps the tree valid.
 * - `self`: the category would be its own parent.
 * - `cycle`: the new parent is the category itself or one of its descendants.
 * - `missing_parent`: the new parent, or a category above it, doesn't exist.
 * - `too_deep`: the category or its subtree would sit deeper than
 *   {@link MAX_CATEGORY_DEPTH}.
 */
export type CategoryParentCheck = 'ok' | 'self' | 'cycle' | 'missing_parent' | 'too_deep';

/**
 * Checks giving category `id` the parent `parentId` (undefined: make it
 * top-level). Walks up from the new parent through `lookup`, which may be
 * async, so a store can read each parent as it goes.
 *
 * `subtreeHeight` is how many levels the category brings with it: 1 for a
 * category with no children, 2 when it has children but no grandchildren, and
 * so on. A new category is 1. Anything but a whole number from 1 is a bug in
 * the caller, so it throws a RangeError.
 */
export async function checkCategoryParent(
  lookup: (id: string) => CategoryNode | undefined | Promise<CategoryNode | undefined>,
  id: string,
  parentId: string | undefined,
  subtreeHeight = 1
): Promise<CategoryParentCheck> {
  if (!Number.isInteger(subtreeHeight) || subtreeHeight < 1) {
    throw new RangeError(
      `subtreeHeight must be a whole number from 1, got ${String(subtreeHeight)}`
    );
  }
  if (subtreeHeight > MAX_CATEGORY_DEPTH) return 'too_deep';
  if (parentId === undefined) return 'ok';
  if (parentId === id) return 'self';
  // Levels above the category once it moves: the parent and its ancestors.
  // The whole chain is walked first, so a cycle or a missing parent is
  // reported as such rather than as depth. A valid chain is at most
  // MAX_CATEGORY_DEPTH long; a longer one (a cycle above the new parent) stops
  // the walk there.
  let levels = 0;
  for (let current: string | undefined = parentId; current !== undefined;) {
    if (current === id) return 'cycle';
    if (levels === MAX_CATEGORY_DEPTH) return 'too_deep';
    levels += 1;
    const node = await lookup(current);
    if (node === undefined) return 'missing_parent';
    current = node.parentId;
  }
  return levels + subtreeHeight > MAX_CATEGORY_DEPTH ? 'too_deep' : 'ok';
}
