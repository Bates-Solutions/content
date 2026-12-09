import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEY_NAMES,
  assertPrefix,
  decodeCursor,
  encodeCursor,
  itemKey,
  slugKey,
  statusPartition,
  statusSortKey,
} from '../keys.js';

describe('assertPrefix', () => {
  it('accepts plain prefixes', () => {
    expect(() => {
      assertPrefix('blog');
    }).not.toThrow();
    expect(() => {
      assertPrefix('tenant_42.blog:v1-a');
    }).not.toThrow();
  });

  it.each(['', 'a#b', 'a b', 'x'.repeat(65)])('rejects %j', (prefix) => {
    expect(() => {
      assertPrefix(prefix);
    }).toThrow(RangeError);
  });
});

describe('keys', () => {
  it('encodes ids and slugs so a # cannot forge another key', () => {
    expect(itemKey('s', 'article', 'a#slug#x')).toEqual({
      pk: 's#article#a%23slug%23x',
      sk: 'item',
    });
  });

  it('scopes page slugs to their parent, and article slugs to the site', () => {
    expect(slugKey('s', 'article', 'hello', 'ignored').pk).toBe('s#slug#article#hello');
    expect(slugKey('s', 'page', 'team', 'p1').pk).toBe('s#slug#page#p1#team');
    expect(slugKey('s', 'page', 'team').pk).toBe('s#slug#page##team');
  });

  it('partitions the index by kind and status', () => {
    expect(statusPartition('s', 'page', 'in_review')).toBe('s#page#status#in_review');
  });
});

describe('statusSortKey', () => {
  const base = { id: 'a1', updatedAt: '2026-12-01T00:00:00.000Z' };

  it('orders published items by publishedAt, in UTC', () => {
    expect(
      statusSortKey({ ...base, status: 'published', publishedAt: '2026-12-02T10:00:00+02:00' })
    ).toBe('2026-12-02T08:00:00.000Z#a1');
  });

  it('orders scheduled items by scheduledFor', () => {
    expect(
      statusSortKey({ ...base, status: 'scheduled', scheduledFor: '2026-12-03T00:00:00.000Z' })
    ).toBe('2026-12-03T00:00:00.000Z#a1');
  });

  it('falls back to updatedAt for drafts and never-published archives', () => {
    expect(statusSortKey({ ...base, status: 'draft' })).toBe('2026-12-01T00:00:00.000Z#a1');
    expect(statusSortKey({ ...base, status: 'archived' })).toBe('2026-12-01T00:00:00.000Z#a1');
  });
});

describe('cursors', () => {
  const names = DEFAULT_KEY_NAMES;
  const key = { pk: 's#article#a1', sk: 'item', gsi1pk: 's#article#status#draft', gsi1sk: 't#a1' };
  const decode = (cursor: string, partition = 's#article#status#draft') =>
    decodeCursor(cursor, names, partition, 's#article#');

  it('round-trips a key from the same list', () => {
    expect(decode(encodeCursor(key))).toEqual(key);
  });

  it('refuses a cursor from another list or site', () => {
    expect(decode(encodeCursor(key), 's#article#status#published')).toBeUndefined();
    expect(decode(encodeCursor(key), 'other#article#status#draft')).toBeUndefined();
  });

  it.each([
    ['not base64 JSON', 'nope'],
    ['an array', encodeCursor([] as unknown as Record<string, unknown>)],
    ['a missing attribute', encodeCursor({ ...key, sk: undefined })],
    ['an extra attribute', encodeCursor({ ...key, extra: 'x' })],
    ['a non-string value', encodeCursor({ ...key, sk: 1 })],
    ['empty key values', encodeCursor({ ...key, pk: '', sk: '', gsi1sk: '' })],
    ['an item key from another site', encodeCursor({ ...key, pk: 'other#article#a1' })],
    ['an item key of another kind', encodeCursor({ ...key, pk: 's#page#a1' })],
    ['a slug claim as the item key', encodeCursor({ ...key, sk: 'slug' })],
  ])('refuses %s', (_label, cursor) => {
    expect(decode(cursor)).toBeUndefined();
  });
});
