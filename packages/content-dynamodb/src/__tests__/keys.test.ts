import { describe, expect, it } from 'vitest';
import {
  DEFAULT_KEY_NAMES,
  archivePartition,
  assertPrefix,
  childKey,
  childrenPartition,
  decodeArchiveCursor,
  decodeCursor,
  decodeTableCursor,
  encodeCursor,
  itemKey,
  membershipKey,
  membershipPartition,
  nameSortKey,
  slugKey,
  statusPartition,
  statusSortKey,
  termPartition,
  treeKey,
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

  it('gives terms one slug space and one list per kind', () => {
    expect(slugKey('s', 'tag', 'news', 'ignored').pk).toBe('s#slug#tag#news');
    expect(termPartition('s', 'author')).toBe('s#author#all');
  });

  it('sorts terms by name ignoring case, then by encoded id', () => {
    expect(nameSortKey('Apple Pie', 'c#1')).toBe('apple pie\u0000c%231');
    // A name sorts before every longer name that starts with it.
    const names = ['Apple Pie', 'Apple!', 'apple', 'Apple-tree'];
    const sorted = names.map((name) => nameSortKey(name, 'z')).sort();
    expect(sorted[0]).toBe(nameSortKey('apple', 'z'));
  });

  it('partitions children by encoded parent, with the top level under no parent', () => {
    expect(childrenPartition('s', 'p#1')).toBe('s#category#children#p%231');
    expect(childrenPartition('s', undefined)).toBe('s#category#children#');
    expect(childKey('s', { id: 'c1', name: 'Kiwi', parentId: 'p1' })).toEqual({
      pk: 's#category#children#p1',
      sk: 'kiwi\u0000c1',
    });
  });

  it('keeps the tree version apart from a category with the id tree', () => {
    expect(treeKey('s')).toEqual({ pk: 's#category#tree', sk: 'tree' });
    expect(itemKey('s', 'category', 'tree').sk).toBe('item');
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

describe('table cursors', () => {
  const names = DEFAULT_KEY_NAMES;
  const key = { pk: 's#category#children#p1', sk: 'kiwi#c1' };
  const decode = (cursor: string, partition = 's#category#children#p1') =>
    decodeTableCursor(cursor, names, partition);

  it('round-trips a key from the same partition', () => {
    expect(decode(encodeCursor(key))).toEqual(key);
  });

  it.each([
    ['another parent', encodeCursor({ ...key, pk: 's#category#children#p2' })],
    ['another site', encodeCursor({ ...key, pk: 'o#category#children#p1' })],
    ['index attributes', encodeCursor({ ...key, gsi1pk: 'x', gsi1sk: 'y' })],
    ['a missing sort key', encodeCursor({ pk: key.pk })],
    ['an empty sort key', encodeCursor({ ...key, sk: '' })],
    ['not base64 JSON', 'nope'],
  ])('refuses %s', (_label, cursor) => {
    expect(decode(cursor)).toBeUndefined();
  });
});

describe('term memberships', () => {
  it('keys a membership by encoded term and article ids', () => {
    expect(membershipPartition('s', 'tag', 't#1')).toBe('s#terms#tag#t%231');
    expect(membershipKey('s', 'tag', 't#1', 'a#1')).toEqual({
      pk: 's#terms#tag#t%231',
      sk: 'a%231',
    });
  });

  it('keeps a term archive apart from the status lists', () => {
    expect(archivePartition('s', 'category', 'c#1')).toBe('s#article#category#c%231#published');
    expect(archivePartition('s', 'tag', 'status')).not.toBe(
      statusPartition('s', 'article', 'published')
    );
  });
});

describe('archive cursors', () => {
  const names = DEFAULT_KEY_NAMES;
  const key = {
    pk: 's#terms#tag#t1',
    sk: 'a1',
    gsi1pk: 's#article#tag#t1#published',
    gsi1sk: 't#a1',
  };
  const decode = (cursor: string, termId = 't1') =>
    decodeArchiveCursor(
      cursor,
      names,
      archivePartition('s', 'tag', termId),
      membershipPartition('s', 'tag', termId)
    );

  it('round-trips a key from the same archive', () => {
    expect(decode(encodeCursor(key))).toEqual(key);
  });

  it.each([
    ['another term', encodeCursor(key), 't2'],
    ['a membership of another term', encodeCursor({ ...key, pk: 's#terms#tag#t2' }), 't1'],
    ['an article item key', encodeCursor({ ...key, pk: 's#article#a1', sk: 'item' }), 't1'],
    ['a status list cursor', encodeCursor({ ...key, gsi1pk: 's#article#status#published' }), 't1'],
    ['a missing attribute', encodeCursor({ ...key, gsi1sk: undefined }), 't1'],
  ])('refuses a cursor from %s', (_label, cursor, termId) => {
    expect(decode(cursor, termId)).toBeUndefined();
  });
});
