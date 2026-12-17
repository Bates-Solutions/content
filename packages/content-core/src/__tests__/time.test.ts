import { describe, expect, it } from 'vitest';
import { requireUtcTimestamp, toUtcTimestamp } from '../index.js';

describe('toUtcTimestamp', () => {
  it('converts a time with an offset to UTC', () => {
    expect(toUtcTimestamp('2026-12-10T00:00:00-08:00')).toBe('2026-12-10T08:00:00.000Z');
    expect(toUtcTimestamp('2026-12-10T08:00Z')).toBe('2026-12-10T08:00:00.000Z');
    expect(toUtcTimestamp('2026-12-10T08:00:00.123+01:30')).toBe('2026-12-10T06:30:00.123Z');
  });

  it.each(['2026-12-10T08:00', '2026-12-10', 'not a date', '2026-13-40T08:00:00Z', ''])(
    'refuses %j',
    (value) => {
      expect(toUtcTimestamp(value)).toBeUndefined();
    }
  );
});

describe('requireUtcTimestamp', () => {
  it('returns the UTC form', () => {
    expect(requireUtcTimestamp('2026-12-10T00:00:00-08:00', 'now')).toBe(
      '2026-12-10T08:00:00.000Z'
    );
  });

  it('throws a RangeError naming the field', () => {
    expect(() => requireUtcTimestamp('2026-12-10T08:00', 'publishedAt')).toThrow(
      new RangeError(
        'publishedAt must be an ISO 8601 timestamp with an offset, got 2026-12-10T08:00'
      )
    );
  });
});
