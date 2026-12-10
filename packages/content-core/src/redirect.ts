import { z } from 'zod';
import { timestampSchema } from './schemas.js';

/** Longest path or target URL a redirect stores. */
export const MAX_REDIRECT_LENGTH = 2048;

/** HTTP statuses a redirect may answer with. 301 (permanent) is the default. */
export const REDIRECT_STATUSES = [301, 302, 307, 308] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

/**
 * Puts a request path in the one form redirects are stored and looked up in,
 * so `/Old/`, `/Old` and `/Old?b=2&a=1#top` find the same redirect as their
 * normalized forms:
 *
 * - one leading slash, no trailing slash (except the root `/`), no empty,
 *   `.` or `..` segments;
 * - each segment percent-encoded the same way, whatever encoding it came in;
 * - query parameters kept and sorted by name; the fragment dropped.
 *
 * Case is kept: paths are case-sensitive. Returns undefined for anything that
 * isn't a path on this site: a full or protocol-relative URL, a backslash, a
 * control character, broken percent-encoding, or more than
 * {@link MAX_REDIRECT_LENGTH} characters.
 */
export function normalizePath(input: string): string | undefined {
  if (!input.startsWith('/') || input.startsWith('//')) return undefined;
  // Browsers read `\` as `/`, so `/\evil.example.com` could leave the site.
  if (UNSAFE.test(input)) return undefined;
  const hash = input.indexOf('#');
  const withoutFragment = hash === -1 ? input : input.slice(0, hash);
  const question = withoutFragment.indexOf('?');
  const pathPart = question === -1 ? withoutFragment : withoutFragment.slice(0, question);
  const queryPart = question === -1 ? '' : withoutFragment.slice(question + 1);

  const segments: string[] = [];
  for (const raw of pathPart.split('/')) {
    const segment = decode(raw);
    if (segment === undefined) return undefined;
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(encodeURIComponent(segment));
  }

  const params: [string, string][] = [];
  for (const pair of queryPart.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const name = decode(equals === -1 ? pair : pair.slice(0, equals), true);
    const value = decode(equals === -1 ? '' : pair.slice(equals + 1), true);
    if (name === undefined || value === undefined) return undefined;
    params.push([name, value]);
  }
  // Stable, so repeated names keep their order, as URLSearchParams.sort does.
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params
    .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(value)}`)
    .join('&');

  const path = `/${segments.join('/')}${query === '' ? '' : `?${query}`}`;
  return path.length <= MAX_REDIRECT_LENGTH ? path : undefined;
}

/** Backslashes and control characters, which have no place in a stored path or URL. */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\\\u0000-\u001f\u007f]/;

/** Percent-decodes one segment or query part; undefined for broken encoding. */
function decode(value: string, plusIsSpace = false): string | undefined {
  try {
    return decodeURIComponent(plusIsSpace ? value.replace(/\+/g, ' ') : value);
  } catch {
    return undefined;
  }
}

/** An absolute http(s) URL with a host and no whitespace: a target off this site. */
const ABSOLUTE_URL = /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:[/?#]\S*)?$/i;

function isAbsoluteUrl(value: string): boolean {
  return ABSOLUTE_URL.test(value) && !UNSAFE.test(value);
}

/** A path already in {@link normalizePath} form. */
const redirectPathSchema = z
  .string()
  .max(MAX_REDIRECT_LENGTH)
  .refine((value) => normalizePath(value) === value, {
    error: 'Path must be normalized: see normalizePath',
  });

/** A normalized path, or an absolute http(s) URL. */
const redirectTargetSchema = z
  .string()
  .max(MAX_REDIRECT_LENGTH)
  .refine((value) => normalizePath(value) === value || isAbsoluteUrl(value), {
    error: 'Target must be a normalized path or an absolute http(s) URL',
  });

export const redirectSchema: z.ZodObject<{
  /** The old path, normalized. One redirect per path. */
  from: z.ZodString;
  /** Where it goes: a normalized path on the site, or an absolute http(s) URL. */
  to: z.ZodString;
  /** The HTTP status to answer with. Default 301. */
  status: z.ZodDefault<z.ZodLiteral<RedirectStatus>>;
  createdAt: z.ZodISODateTime;
  updatedAt: z.ZodISODateTime;
}> = z.object({
  from: redirectPathSchema,
  to: redirectTargetSchema,
  status: z.literal(REDIRECT_STATUSES).default(301),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Redirect = z.infer<typeof redirectSchema>;

/** The fields {@link planRedirect} works on; a stored redirect carries more. */
export interface RedirectRule {
  from: string;
  to: string;
  status: RedirectStatus;
}

/**
 * The result of {@link planRedirect}. On success, store `redirect` and write
 * every entry of `rewrites`; on failure, store nothing:
 *
 * - `self`: the redirect points at its own path.
 * - `loop`: following the target leads back to the redirect's own path.
 */
export type RedirectPlan<T extends RedirectRule> =
  { ok: true; redirect: RedirectRule; rewrites: T[] } | { ok: false; error: 'self' | 'loop' };

/**
 * Plans adding (or changing) the redirect `next`, keeping the stored set free
 * of chains, so a lookup is always one hop:
 *
 * - `target` is the stored redirect whose `from` is `next.to`, if any. With
 *   B→C stored, adding A→B stores A→C.
 * - `incoming` are the stored redirects whose `to` is `next.from`. With X→A
 *   stored, adding A→B rewrites it to X→B (or X→C, as above). Each keeps its
 *   own status and other fields.
 *
 * Both paths must already be normalized. Because the stored set has no chains,
 * `target.to` is final; an absolute URL target never has a `target`.
 */
export function planRedirect<T extends RedirectRule>(
  next: RedirectRule,
  target: RedirectRule | undefined,
  incoming: readonly T[]
): RedirectPlan<T> {
  if (next.to === next.from) return { ok: false, error: 'self' };
  const to = target?.from === next.to ? target.to : next.to;
  if (to === next.from) return { ok: false, error: 'loop' };
  const rewrites = incoming
    .filter((rule) => rule.to === next.from && rule.from !== next.from)
    .map((rule) => ({ ...rule, to }));
  // A rewritten redirect that would now point at itself is the loop's other end.
  if (rewrites.some((rule) => rule.from === rule.to)) return { ok: false, error: 'loop' };
  return { ok: true, redirect: { from: next.from, to, status: next.status }, rewrites };
}
