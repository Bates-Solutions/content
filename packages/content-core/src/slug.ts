/** Longest slug the library stores, matching WordPress's `post_name` column. */
export const MAX_SLUG_LENGTH = 200;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Turns a title into a URL slug: lower case ASCII letters and digits joined by
 * single hyphens. Accents are folded (`Café` becomes `cafe`), apostrophes are
 * dropped so `Dad's` reads `dads`, and every other run of punctuation or
 * whitespace becomes one hyphen. The result is cut to {@link MAX_SLUG_LENGTH}
 * at a hyphen where possible, so a long title doesn't end mid-word.
 *
 * Returns an empty string when nothing usable is left (a title of only emoji
 * or non-Latin script); the caller decides the fallback.
 */
export function slugify(input: string): string {
  const slug = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (slug.length <= MAX_SLUG_LENGTH) return slug;

  const cut = slug.slice(0, MAX_SLUG_LENGTH);
  const lastHyphen = cut.lastIndexOf('-');
  return (lastHyphen > 0 ? cut.slice(0, lastHyphen) : cut).replace(/-+$/, '');
}

/** True when `slug` is already in the form {@link slugify} produces. */
export function isValidSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= MAX_SLUG_LENGTH && SLUG_PATTERN.test(slug);
}
