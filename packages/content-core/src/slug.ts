/** Longest slug the library stores, matching WordPress's `post_name` column. */
export const MAX_SLUG_LENGTH = 200;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Combining diacritical marks, left behind by NFKD decomposition. */
const COMBINING_MARKS = /[̀-ͯ]/g;

/**
 * Latin letters NFKD can't split into a base letter and an accent, spelled the
 * way WordPress's `remove_accents` spells them.
 */
const FOLD: Record<string, string> = {
  ß: 'ss',
  æ: 'ae',
  ø: 'o',
  œ: 'oe',
  đ: 'd',
  ð: 'd',
  ł: 'l',
  þ: 'th',
  ı: 'i',
};
const FOLD_PATTERN = new RegExp(`[${Object.keys(FOLD).join('')}]`, 'g');

/** Below this, a cut at the last hyphen would lose too much of the title. */
const MIN_CUT = MAX_SLUG_LENGTH / 2;

/** Options for {@link slugify}. */
export interface SlugifyOptions {
  /**
   * Runs on the input before anything else, so a host can bring its own
   * transliterator (for example `any-ascii` or `transliteration`) for titles in
   * other scripts. Its output goes through the usual rules, so it needn't be a
   * slug itself.
   */
  transliterate?: ((input: string) => string) | undefined;
  /**
   * Used when nothing usable is left of the input, typically the item's id. It
   * is slugified by the same rules: a ULID comes out in lower case, and a UUID
   * keeps its hyphens.
   */
  fallback?: string | undefined;
}

/**
 * Turns a title into a URL slug: lower case ASCII letters and digits joined by
 * single hyphens. Accents are folded (`Café` becomes `cafe`, `Straße` becomes
 * `strasse`), apostrophes are dropped so `Dad's` reads `dads`, and every other
 * run of punctuation or whitespace becomes one hyphen. The result is cut to
 * {@link MAX_SLUG_LENGTH} at a hyphen where that keeps at least half of it, so
 * a long title doesn't end mid-word.
 *
 * A title of only emoji or non-Latin script leaves nothing usable. Pass
 * `transliterate` to turn other scripts into Latin letters first, and
 * `fallback` (the item's id, say) for what is left over. With neither, or when
 * the fallback leaves nothing usable either, the result is an empty string,
 * which {@link isValidSlug} refuses.
 *
 * Because of the second parameter, `titles.map(slugify)` no longer type-checks
 * (`map` passes the index there); write `titles.map((title) => slugify(title))`.
 */
export function slugify(input: string, options: SlugifyOptions = {}): string {
  const { transliterate, fallback } = options;
  const slug = toSlug(transliterate ? transliterate(input) : input);
  return slug === '' && fallback !== undefined ? toSlug(fallback) : slug;
}

function toSlug(input: string): string {
  // Lower case first: `İ` lowers to `i` plus a combining dot, which the mark
  // strip then removes.
  const slug = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(FOLD_PATTERN, (ch) => FOLD[ch] ?? '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length <= MAX_SLUG_LENGTH) return slug;
  // The slug has no doubled hyphens, so a hyphen right after the limit means
  // the cut already falls between words.
  if (slug[MAX_SLUG_LENGTH] === '-') return slug.slice(0, MAX_SLUG_LENGTH);

  const cut = slug.slice(0, MAX_SLUG_LENGTH);
  const lastHyphen = cut.lastIndexOf('-');
  return lastHyphen >= MIN_CUT ? cut.slice(0, lastHyphen) : cut;
}

/** True when `slug` is already in the form {@link slugify} produces. */
export function isValidSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(slug);
}
