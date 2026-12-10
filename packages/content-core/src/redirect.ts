import { z } from 'zod';
import { timestampSchema } from './schemas.js';

/** Longest path or target URL a redirect stores. */
export const MAX_REDIRECT_LENGTH = 2048;

/** HTTP statuses a redirect may answer with. 301 (permanent) is the default. */
export const REDIRECT_STATUSES = [301, 302, 307, 308] as const;
export type RedirectStatus = (typeof REDIRECT_STATUSES)[number];

/** True for 302 and 307: browsers and search engines keep the old URL. */
export function isTemporaryRedirect(status: RedirectStatus): boolean {
  return status === 302 || status === 307;
}

/**
 * Puts a request path in the one form redirects are stored and looked up in,
 * so spelling differences don't matter: `/Old/` and `/Old#top` both become
 * `/Old`, and `/Old?b=2&a=1` becomes `/Old?a=1&b=2`.
 *
 * - one leading slash, no trailing slash (except the root `/`), no empty,
 *   `.` or `..` segments;
 * - each segment percent-encoded the same way, whatever encoding it came in;
 * - query parameters kept and sorted by name; the fragment dropped.
 *
 * The query is part of the path, so `/old?p=1` and `/old` are different
 * redirects: store `/?p=123` for a WordPress `?p=` link. To let tracking
 * parameters through, a host looks up the path with its query first and, when
 * that finds nothing, the path without it.
 *
 * Case is kept: paths are case-sensitive. Returns undefined for anything that
 * isn't a path on this site: a full or protocol-relative URL, a backslash, a
 * control character, broken percent-encoding (including an unpaired
 * surrogate), or more than {@link MAX_REDIRECT_LENGTH} characters. It never
 * throws.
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
    const encoded = encode(segment);
    if (encoded === undefined) return undefined;
    segments.push(encoded);
  }

  const params: [string, string][] = [];
  for (const pair of queryPart.split('&')) {
    if (pair === '') continue;
    const equals = pair.indexOf('=');
    const name = decode(equals === -1 ? pair : pair.slice(0, equals), true);
    const value = decode(equals === -1 ? '' : pair.slice(equals + 1), true);
    const encodedName = name === undefined ? undefined : encode(name);
    const encodedValue = value === undefined ? undefined : encode(value);
    if (encodedName === undefined || encodedValue === undefined) return undefined;
    params.push([name ?? '', `${encodedName}=${encodedValue}`]);
  }
  // Sorted by decoded name; stable, so repeated names keep their order, as
  // URLSearchParams.sort does.
  params.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const query = params.map(([, pair]) => pair).join('&');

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

/** Percent-encodes a decoded part; undefined for an unpaired surrogate. */
function encode(value: string): string | undefined {
  try {
    return encodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * An absolute http(s) URL off this site, safe to send as a `Location` header:
 * a host of dot-separated labels (an internationalized domain in its `xn--`
 * form), an optional port, and only printable ASCII other than `\` after it. Anything else
 * (a raw non-ASCII path, a space, an empty label) must be percent-encoded or
 * punycoded first.
 */
const ABSOLUTE_URL =
  /^https?:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::(\d{1,5}))?(?:[/?#][\x21-\x5b\x5d-\x7e]*)?$/i;

function isAbsoluteUrl(value: string): boolean {
  const match = ABSOLUTE_URL.exec(value);
  if (match === null) return false;
  const port = match[1];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535);
}

/** A path already in {@link normalizePath} form. */
const redirectPathSchema = z
  .string()
  .max(MAX_REDIRECT_LENGTH)
  .refine((value) => normalizePath(value) === value, {
    error: 'Path must be normalized: see normalizePath',
  });

/**
 * A normalized path, or an absolute http(s) URL. A path target has no
 * `#fragment` (normalized paths never do); to land on a section, give an
 * absolute URL, which may carry one.
 */
const redirectTargetSchema = z
  .string()
  .max(MAX_REDIRECT_LENGTH)
  .refine((value) => normalizePath(value) === value || isAbsoluteUrl(value), {
    error: 'Target must be a normalized path or an absolute http(s) URL',
  });

export const redirectSchema: z.ZodObject<{
  /** The old path, normalized. One redirect per path. */
  from: z.ZodString;
  /**
   * Where it goes: a normalized path on the site (no `#fragment`), or an
   * absolute http(s) URL (which may carry one).
   */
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
 * - `temporary`: collapsing would run through a temporary (302 or 307)
 *   redirect, turning it into a permanent one that browsers cache.
 */
export type RedirectPlan<T extends RedirectRule> =
  | { ok: true; redirect: RedirectRule; rewrites: T[] }
  | { ok: false; error: 'self' | 'loop' | 'temporary' };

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
 * Chains never collapse through a temporary (302 or 307) redirect, since
 * that would make it permanent: adding A→B when B→C is temporary, or adding a
 * temporary A→B while redirects point at A, is refused with `temporary`. Point
 * the redirect straight at where it should go instead. A permanent hop may end
 * in a temporary one: with B→C stored as 301, a temporary A→B stores A→C as
 * temporary, and X→A stored as 302 is rewritten to X→B still as 302.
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
  const via = target?.from === next.to ? target : undefined;
  const to = via?.to ?? next.to;
  if (to === next.from) return { ok: false, error: 'loop' };
  const pointing = incoming.filter((rule) => rule.to === next.from && rule.from !== next.from);
  const rewrites = pointing.map((rule) => ({ ...rule, to }));
  // A rewritten redirect that would now point at itself is the loop's other end.
  if (rewrites.some((rule) => rule.from === rule.to)) return { ok: false, error: 'loop' };
  if (via !== undefined && isTemporaryRedirect(via.status)) {
    return { ok: false, error: 'temporary' };
  }
  if (pointing.length > 0 && isTemporaryRedirect(next.status)) {
    return { ok: false, error: 'temporary' };
  }
  return { ok: true, redirect: { from: next.from, to, status: next.status }, rewrites };
}
