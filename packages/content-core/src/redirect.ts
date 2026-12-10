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

/** Scheme, host and port at the start of an absolute URL. */
const ORIGIN = /^(https?):\/\/([^/?#:]+)(?::(\d+))?/i;

/** The host, the port (empty when it is the scheme's default) and the rest of a URL. */
function splitOrigin(url: string): { host: string; port: string; rest: string } {
  const match = ORIGIN.exec(url);
  const scheme = (match?.[1] ?? '').toLowerCase();
  const port = match?.[3];
  const defaultPort = scheme === 'https' ? 443 : 80;
  return {
    host: (match?.[2] ?? '').toLowerCase(),
    port: port === undefined || Number(port) === defaultPort ? '' : String(Number(port)),
    rest: url.slice(match?.[0].length ?? 0),
  };
}

/**
 * The normalized path of `url` when it is an absolute URL on the site, or
 * undefined when it is anywhere else. `origins` is every origin the site
 * answers on (such as `https://example.com` and `https://www.example.com`):
 * list each one that serves or redirects to these paths. Editors often paste
 * full URLs: convert a redirect target with this before {@link planRedirect},
 * which never looks behind an absolute URL, so a loop through one would go
 * unnoticed.
 *
 * Hosts compare without case, http and https count as the same site, and a
 * default port (80 or 443) is the same as none. The fragment is dropped, as
 * {@link normalizePath} does. Throws a RangeError when the list is empty or an
 * origin is not an http(s) origin with no path.
 */
export function sitePath(url: string, origins: string | readonly string[]): string | undefined {
  const list = typeof origins === 'string' ? [origins] : origins;
  if (list.length === 0) throw new RangeError('origins must list at least one origin');
  const sites = list.map((origin) => {
    const site = splitOrigin(origin);
    if (!isAbsoluteUrl(origin) || (site.rest !== '' && site.rest !== '/')) {
      throw new RangeError(
        `origin must be an http(s) origin such as https://example.com, got ${origin}`
      );
    }
    return site;
  });
  if (!isAbsoluteUrl(url)) return undefined;
  const target = splitOrigin(url);
  if (!sites.some((site) => target.host === site.host && target.port === site.port)) {
    return undefined;
  }
  return normalizePath(target.rest.startsWith('/') ? target.rest : `/${target.rest}`);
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

/**
 * The most redirects {@link planRedirect} lets a request pass through,
 * counted from the new redirect on (and from each redirect it rewrites).
 * Only those are checked: a redirect that points at one of them, or further
 * up the chain, isn't counted, so its chain can grow past this. A redirect
 * added at the end of a chain lengthens every chain that leads into it.
 */
export const MAX_REDIRECT_HOPS = 5;

/** The fields {@link planRedirect} works on; a stored redirect carries more. */
export interface RedirectRule {
  from: string;
  to: string;
  status: RedirectStatus;
}

/** Finds the stored redirect for a normalized path, if there is one. */
export type RedirectLookup = (
  from: string
) => RedirectRule | undefined | PromiseLike<RedirectRule | undefined>;

/**
 * The result of {@link planRedirect}. On success, store `redirect` and write
 * every entry of `rewrites`; on failure, store nothing:
 *
 * - `self`: the redirect points at its own path.
 * - `loop`: following the redirect leads back to its own path.
 * - `too_long`: following it, starting at its own path, takes a request
 *   through more than {@link MAX_REDIRECT_HOPS} redirects.
 */
export type RedirectPlan<T extends RedirectRule> =
  | { ok: true; redirect: RedirectRule; rewrites: T[] }
  | { ok: false; error: 'self' | 'loop' | 'too_long' };

/**
 * Plans adding (or changing) the redirect `next`, collapsing chains through
 * permanent (301 or 308) redirects so most lookups take one hop:
 *
 * - `lookup` finds a stored redirect by its path. With B→C stored as
 *   permanent, adding A→B stores A→C.
 * - `incoming` are the stored redirects whose `to` is `next.from`. With X→A
 *   stored, adding a permanent A→B rewrites it to X→B (or X→C, as above).
 *   Each keeps its own status and other fields.
 *
 * A temporary (302 or 307) redirect is never collapsed through, since that
 * would make it permanent. Adding A→B when B→C is temporary stores A→B, and a
 * temporary A→B leaves X→A as it is; a request then takes one hop more. A
 * permanent hop may end in a temporary one: with B→C stored as 301, a
 * temporary A→B stores A→C, still temporary.
 *
 * Collapsing is final: once A→B and B→C are stored as A→C, making B→C
 * temporary later leaves A→C permanent. Change A's redirect as well if it
 * should follow B.
 *
 * Both paths must be normalized. An absolute URL target is never looked up:
 * convert one on the site's own origin with {@link sitePath} first. `lookup`
 * is called at most {@link MAX_REDIRECT_HOPS} + 1 times.
 */
export async function planRedirect<T extends RedirectRule>(
  next: RedirectRule,
  lookup: RedirectLookup,
  incoming: readonly T[]
): Promise<RedirectPlan<T>> {
  if (next.to === next.from) return { ok: false, error: 'self' };
  const find = async (path: string): Promise<RedirectRule | undefined> => {
    if (!path.startsWith('/')) return undefined;
    const rule = await lookup(path);
    return rule?.from === path ? rule : undefined;
  };
  const target = await find(next.to);
  const via = target !== undefined && !isTemporaryRedirect(target.status) ? target : undefined;
  const to = via?.to ?? next.to;

  // Follow where the redirect leads, counting the hops a request takes.
  let current = to;
  let ahead = via === undefined ? target : await find(to);
  for (let hops = 1; ; hops += 1) {
    if (current === next.from) return { ok: false, error: 'loop' };
    if (ahead === undefined) break;
    if (hops === MAX_REDIRECT_HOPS) return { ok: false, error: 'too_long' };
    current = ahead.to;
    ahead = await find(current);
  }

  const rewrites = isTemporaryRedirect(next.status)
    ? []
    : incoming
        .filter((rule) => rule.to === next.from && rule.from !== next.from)
        .map((rule) => ({ ...rule, to }));
  // A rewritten redirect that would now point at itself is the loop's other end.
  if (rewrites.some((rule) => rule.from === rule.to)) return { ok: false, error: 'loop' };
  return { ok: true, redirect: { from: next.from, to, status: next.status }, rewrites };
}
