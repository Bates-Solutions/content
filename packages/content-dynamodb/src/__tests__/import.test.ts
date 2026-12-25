import { describe, expect, it } from 'vitest';
import type { Importer } from '../index.js';
import { importItems } from '../index.js';
import type { Stored, StoreResult } from '../store.js';

interface Item {
  id: string;
}

/** An importer that answers by id: `exists`, `slug_taken`, a throw, or a write. */
function fake(delay = 0): Importer<Item> & { calls: string[]; peak: number } {
  let running = 0;
  const state = {
    calls: [] as string[],
    peak: 0,
    async importItem(item: Item): Promise<StoreResult<Stored<Item>>> {
      state.calls.push(item.id);
      running++;
      state.peak = Math.max(state.peak, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (item.id.startsWith('dup')) return { ok: false, error: 'exists' };
        if (item.id.startsWith('taken')) return { ok: false, error: 'slug_taken' };
        if (item.id.startsWith('boom')) throw new Error('network down');
        return { ok: true, value: { item, rev: 1 } };
      } finally {
        running--;
      }
    },
  };
  return state;
}

describe('importItems', () => {
  it('reports every item in the order given, carrying on past failures', async () => {
    const repo = fake();
    const items = ['a', 'dup-b', 'boom-c', 'taken-d', 'e'].map((id) => ({ id }));
    const out = await importItems(repo, items);
    expect(out.map((o) => [o.index, o.id, o.result])).toStrictEqual([
      [0, 'a', 'created'],
      [1, 'dup-b', 'skipped'],
      [2, 'boom-c', 'threw'],
      [3, 'taken-d', 'failed'],
      [4, 'e', 'created'],
    ]);
    expect(out[0]).toMatchObject({ value: { item: { id: 'a' }, rev: 1 } });
    expect(out[2]).toMatchObject({ error: new Error('network down') });
    expect(out[3]).toMatchObject({ failure: { ok: false, error: 'slug_taken' } });
    expect(repo.calls.sort()).toStrictEqual(items.map((i) => i.id).sort());
  });

  it('writes at most `concurrency` items at once, 4 by default', async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ id: `i${String(i)}` }));
    const byDefault = fake(5);
    await importItems(byDefault, items);
    expect(byDefault.peak).toBe(4);
    const one = fake(5);
    await importItems(one, items, { concurrency: 1 });
    expect(one.peak).toBe(1);
  });

  it('refuses a concurrency outside 1 to 25', async () => {
    for (const concurrency of [0, 26, 1.5, Number.NaN]) {
      await expect(importItems(fake(), [], { concurrency })).rejects.toThrow(RangeError);
    }
  });

  it('returns nothing for no items, and reports an item with no id', async () => {
    expect(await importItems(fake(), [])).toStrictEqual([]);
    const repo: Importer<unknown> = {
      importItem: () => Promise.resolve({ ok: false, error: 'invalid', issues: [] }),
    };
    expect(await importItems(repo, [{}, null])).toMatchObject([
      { index: 0, id: undefined, result: 'failed' },
      { index: 1, id: undefined, result: 'failed' },
    ]);
  });
});
