import { describe, expect, it } from 'vitest';
import { MAX_SLUG_LENGTH, isValidSlug, slugify } from '../slug.js';

describe('slugify', () => {
  it.each([
    ['Hello World', 'hello-world'],
    ['  Leading and trailing  ', 'leading-and-trailing'],
    ['Café crème brûlée', 'cafe-creme-brulee'],
    ["Dad's Garden", 'dads-garden'],
    ['Dad’s Garden', 'dads-garden'],
    ['Q3 2026: rates, gold & silver!', 'q3-2026-rates-gold-silver'],
    ['already-a-slug', 'already-a-slug'],
    ['multiple---hyphens___and   spaces', 'multiple-hyphens-and-spaces'],
    ['Straße', 'strasse'],
    ['Øresund', 'oresund'],
    ["Æsop's Fables", 'aesops-fables'],
    ['Đorđe', 'dorde'],
    ['Łódź', 'lodz'],
    ['Þorn', 'thorn'],
    ['Œuvre', 'oeuvre'],
    ['İstanbul', 'istanbul'],
  ])('%s -> %s', (input, expected) => {
    expect(slugify(input)).toBe(expected);
  });

  it('returns an empty string when nothing usable is left', () => {
    expect(slugify('🥒🥒')).toBe('');
    expect(slugify('日本語')).toBe('');
  });

  it('cuts a long title at a hyphen within the limit', () => {
    const slug = slugify(Array.from({ length: 60 }, () => 'pickle').join(' '));
    expect(slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slug.endsWith('pickle')).toBe(true);
    expect(isValidSlug(slug)).toBe(true);
  });

  it('keeps the full limit when the cut already falls between words', () => {
    const slug = slugify('x'.repeat(195) + ' yyyy zzz');
    expect(slug).toBe('x'.repeat(195) + '-yyyy');
    expect(slug).toHaveLength(MAX_SLUG_LENGTH);
  });

  it('cuts mid-word rather than keep less than half the limit', () => {
    expect(slugify('a ' + 'b'.repeat(300))).toBe('a-' + 'b'.repeat(MAX_SLUG_LENGTH - 2));
  });

  it('cuts a single long word at the limit', () => {
    expect(slugify('a'.repeat(250))).toBe('a'.repeat(MAX_SLUG_LENGTH));
  });
});

describe('isValidSlug', () => {
  it.each(['a', 'hello-world', 'q3-2026'])('accepts %s', (slug) => {
    expect(isValidSlug(slug)).toBe(true);
  });

  it.each(['', 'Hello', '-lead', 'trail-', 'double--hyphen', 'under_score', 'a'.repeat(201)])(
    'rejects %j',
    (slug) => {
      expect(isValidSlug(slug)).toBe(false);
    }
  );
});
