import { afterEach, describe, expect, it, vi } from 'vitest';
import { requireUtcTimestamp, toUtcTimestamp } from '../index.js';

describe('toUtcTimestamp', () => {
  it('converts a time with an offset to UTC', () => {
    expect(toUtcTimestamp('2026-12-10T00:00:00-08:00')).toBe('2026-12-10T08:00:00.000Z');
    expect(toUtcTimestamp('2026-12-10T08:00Z')).toBe('2026-12-10T08:00:00.000Z');
    expect(toUtcTimestamp('2026-12-10T08:00:00.123+01:30')).toBe('2026-12-10T06:30:00.123Z');
  });

  it('accepts a leap day and the last second of a day', () => {
    expect(toUtcTimestamp('2028-02-29T12:00:00Z')).toBe('2028-02-29T12:00:00.000Z');
    expect(toUtcTimestamp('2026-12-31T23:59:59+14:00')).toBe('2026-12-31T09:59:59.000Z');
    expect(toUtcTimestamp('0050-01-01T00:00Z')).toBe('0050-01-01T00:00:00.000Z');
  });

  it.each([
    '2026-12-10T08:00',
    '2026-12-10',
    'not a date',
    '2026-13-40T08:00:00Z',
    '',
    '2026-02-30T08:00:00Z',
    '2026-02-29T08:00:00Z',
    '2026-04-31T08:00:00Z',
    '2026-12-10T24:00:00Z',
    '2026-12-10T08:60:00Z',
    '2026-12-10T08:00:60Z',
    '2026-12-10T08:00:00+24:00',
    '2026-12-10T08:00:00+05:60',
  ])('refuses %j', (value) => {
    expect(toUtcTimestamp(value)).toBeUndefined();
  });
});

describe('toUtcTimestamp on an engine that rolls invalid times over', () => {
  // V8 refuses these itself; an engine may instead roll them over, as V8 does with 02-30.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    '2026-12-10T08:60:00Z',
    '2026-12-10T08:00:60Z',
    '2026-12-10T08:00:00+24:00',
    '2026-12-10T08:00:00+05:60',
  ])('refuses %j even when Date.parse accepts it', (value) => {
    vi.spyOn(Date, 'parse').mockReturnValue(Date.UTC(2026, 11, 10, 9));
    expect(toUtcTimestamp(value)).toBeUndefined();
  });

  it('still accepts a valid time with Date.parse stubbed', () => {
    vi.spyOn(Date, 'parse').mockReturnValue(Date.UTC(2026, 11, 10, 9));
    expect(toUtcTimestamp('2026-12-10T08:00:00-01:00')).toBe('2026-12-10T09:00:00.000Z');
  });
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
