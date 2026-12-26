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

describe('slugify options', () => {
  const ulid = '01JG5XQ0A4ZQ8R9W3E7T6Y5V2K';
  const uuid = '3f2b8c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';

  it.each([['Привет'], ['日本語'], ['🥒🥒'], ['']])('uses the fallback for %j', (title) => {
    expect(slugify(title, { fallback: ulid })).toBe(ulid.toLowerCase());
  });

  it('keeps the hyphens of a UUID fallback', () => {
    expect(slugify('日本語', { fallback: uuid })).toBe(uuid);
  });

  it('ignores the fallback when the title gives a slug', () => {
    expect(slugify('Hello World', { fallback: ulid })).toBe('hello-world');
  });

  it('slugifies the fallback by the usual rules', () => {
    expect(slugify('日本語', { fallback: 'Post #12' })).toBe('post-12');
    expect(slugify('日本語', { fallback: 'a'.repeat(250) })).toBe('a'.repeat(MAX_SLUG_LENGTH));
  });

  it('returns an empty string when the fallback leaves nothing usable', () => {
    expect(slugify('日本語', { fallback: '—' })).toBe('');
    expect(slugify('日本語', { fallback: '' })).toBe('');
  });

  it('runs the transliterator on the raw input, then the usual rules', () => {
    const seen: string[] = [];
    const slug = slugify('Привет, мир', {
      transliterate: (text) => {
        seen.push(text);
        return text === 'Привет, мир' ? 'Privét,  Mir!' : text;
      },
    });
    expect(seen).toEqual(['Привет, мир']);
    expect(slug).toBe('privet-mir');
  });

  it('cuts a long transliteration to the limit', () => {
    const slug = slugify('x', { transliterate: () => 'word '.repeat(60) });
    expect(slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(isValidSlug(slug)).toBe(true);
  });

  it('falls back only when the transliteration leaves nothing usable', () => {
    expect(slugify('日本語', { transliterate: () => 'Nihongo', fallback: ulid })).toBe('nihongo');
    expect(slugify('🥒', { transliterate: (text) => text, fallback: ulid })).toBe(
      ulid.toLowerCase()
    );
  });

  it('does not run the transliterator on the fallback', () => {
    let calls = 0;
    slugify('日本語', {
      transliterate: () => {
        calls += 1;
        return '';
      },
      fallback: ulid,
    });
    expect(calls).toBe(1);
  });

  it('gives a valid slug whenever the result is non-empty', () => {
    for (const fallback of [ulid, uuid, 'Post #12']) {
      expect(isValidSlug(slugify('日本語', { fallback }))).toBe(true);
    }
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
