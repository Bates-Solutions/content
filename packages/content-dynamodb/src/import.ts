import { requireUtcTimestamp } from '@bates-solutions/content-core';
import type { Stored, StoreResult } from './store.js';

/** What {@link importItems} needs: `store.articles` or `store.pages`. */
export interface Importer<T> {
  importItem(item: T, now: string): Promise<StoreResult<Stored<T>>>;
}

export interface ImportOptions {
  /** Items written at once, 1 to 25; default 4. */
  concurrency?: number | undefined;
}

/** A failed `importItem` result: why the item wasn't written. */
export type ImportFailure<T> = Exclude<StoreResult<Stored<T>>, { ok: true }>;

/** What happened to one item, in the order the items were given. */
export type ImportOutcome<T> =
  | { index: number; id: string | undefined; result: 'created'; value: Stored<T> }
  /** The id was taken (`exists`), by an item or by one removed since, so nothing was written. */
  | { index: number; id: string | undefined; result: 'skipped' }
  /** The store refused the item: `invalid`, `slug_taken`, `term_missing` and so on. */
  | { index: number; id: string | undefined; result: 'failed'; failure: ImportFailure<T> }
  /** The write threw, such as on a network or permission error. */
  | { index: number; id: string | undefined; result: 'threw'; error: unknown };

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 25;

/**
 * Imports items through `repository.importItem`, a few at a time, and reports
 * each one. It never stops part-way: an item that fails or throws is
 * reported, and the rest are still written. Run it again after fixing the
 * failures: items already imported, and items removed since, come back
 * `skipped`. `now` is passed to each `importItem`. A bad `now` or `concurrency`
 * throws a RangeError before anything is written.
 *
 * Articles may only reference terms that exist, so import authors, categories
 * and tags first.
 */
export async function importItems<T>(
  repository: Importer<T>,
  items: readonly T[],
  now: string,
  options: ImportOptions = {}
): Promise<ImportOutcome<T>[]> {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    throw new RangeError(`concurrency must be a whole number from 1 to ${String(MAX_CONCURRENCY)}`);
  }
  // Checked before any write, so a bad `now` isn't reported as every item throwing.
  requireUtcTimestamp(now, 'now');
  const outcomes = new Array<ImportOutcome<T>>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      const item = items[index] as T;
      const id = idOf(item);
      try {
        const written = await repository.importItem(item, now);
        outcomes[index] = written.ok
          ? { index, id, result: 'created', value: written.value }
          : written.error === 'exists'
            ? { index, id, result: 'skipped' }
            : { index, id, result: 'failed', failure: written };
      } catch (error) {
        outcomes[index] = { index, id, result: 'threw', error };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return outcomes;
}

/** The item's id when it has one, for the report; an item missing it fails as `invalid`. */
function idOf(item: unknown): string | undefined {
  const id: unknown =
    typeof item === 'object' && item !== null ? Reflect.get(item, 'id') : undefined;
  return typeof id === 'string' ? id : undefined;
}
