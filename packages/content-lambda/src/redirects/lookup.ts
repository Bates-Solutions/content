import type { Article, Page, RedirectStatus } from '@bates-solutions/content-core';
import { isValidSlug, normalizePath } from '@bates-solutions/content-core';
import type { ContentStore, ReadOptions } from '@bates-solutions/content-dynamodb';

/** The item a public path names: an article by its slug, or a page by its slugs from the top. */
export type RouteMatch =
  { kind: 'article'; slug: string } | { kind: 'page'; slugs: readonly string[] };

/**
 * The host's URL scheme for articles and pages, both ways, so an old slug can
 * be redirected to the item's current URL.
 */
export interface ContentRoutes {
  /**
   * The item a path names, or undefined when it is not an article or page URL.
   * Gets the path normalized (see content-core's `normalizePath`), without its
   * query.
   */
  match(path: string): RouteMatch | undefined;
  /** An article's URL: a path on the site or an absolute URL. */
  article(article: Article): string;
  /** A page's URL, given its slugs and its ancestors', from the top. */
  page(page: Page, slugs: readonly string[]): string;
}

/** Where a path redirects to. */
export interface RedirectAnswer {
  status: RedirectStatus;
  /** A path on the site or an absolute URL, for the `Location` header. */
  location: string;
  /**
   * A stored redirect, an article or page that moved away from the path, or a
   * link article sent on to its outside URL.
   */
  source: 'redirect' | 'article' | 'page';
}

export interface LookupOptions {
  /** Without routes, only stored redirects are looked up. */
  routes?: ContentRoutes | undefined;
  /**
   * Read strongly consistent. Default false: lookups are public and their
   * answers cached, so eventually consistent reads, at half the cost, are
   * enough; a write may take a second or so to show.
   */
  consistent?: boolean | undefined;
}

/** Deeper than this, a page's ancestors are taken to be broken rather than walked. */
const MAX_PAGE_DEPTH = 64;

/** Printable ASCII other than space, the only characters a `Location` header carries as they are. */
const LOCATION = /^[\x21-\x7e]+$/;

/**
 * Where a public path redirects, or undefined when it doesn't:
 *
 * 1. a stored redirect from the path with its query;
 * 2. a stored redirect from the path without its query, with the query carried
 *    to the target, so links with tracking parameters still redirect;
 * 3. with `routes`, an article or page the path names by a slug it has moved
 *    away from, as 301 to its current URL (the query carried over too). A
 *    page's path moves when its slug or any ancestor's does. A published link
 *    article (content-core's `externalUrl`) has no page, so its slug, current
 *    or old, is 302 to the outside URL, without the query.
 *
 * A path that isn't on the site (see content-core's `normalizePath`) is
 * undefined. A query that can't be normalized (broken percent-encoding, or
 * too long) is left out: the path is looked up without it. Throws when the store does, or when `routes` gives a URL that
 * isn't safe as a `Location` header.
 *
 * A URL from `routes` that is the requested path itself, in any spelling, is
 * no redirect. Give `routes` site paths rather than absolute URLs: an absolute
 * URL on the site isn't recognised as the same path.
 */
export async function lookupRedirect(
  store: ContentStore,
  path: string,
  options: LookupOptions = {}
): Promise<RedirectAnswer | undefined> {
  // The path and the query are normalized apart, so a query that can't be
  // (such as a stray `%` in a campaign name) doesn't stop the path's lookup.
  const hash = path.indexOf('#');
  const withoutFragment = hash === -1 ? path : path.slice(0, hash);
  const question = withoutFragment.indexOf('?');
  const bare = normalizePath(
    question === -1 ? withoutFragment : withoutFragment.slice(0, question)
  );
  if (bare === undefined) return undefined;
  const full = question === -1 ? bare : (normalizePath(withoutFragment) ?? bare);
  const query = full === bare ? '' : full.slice(bare.length + 1);
  const read: ReadOptions = { consistent: options.consistent === true };

  if (query !== '') {
    const exact = await store.redirects.get(full, read);
    if (exact !== undefined) {
      return { status: exact.item.status, location: exact.item.to, source: 'redirect' };
    }
  }
  const stored = await store.redirects.get(bare, read);
  if (stored !== undefined) {
    return {
      status: stored.item.status,
      location: withQuery(stored.item.to, query),
      source: 'redirect',
    };
  }

  const routes = options.routes;
  const match = routes?.match(bare);
  if (routes === undefined || match === undefined) return undefined;
  let location: string | undefined;
  if (match.kind === 'article') {
    const found = isValidSlug(match.slug)
      ? await store.articles.resolveSlug(match.slug, read)
      : undefined;
    // A link article has no page: send readers on to the outside article. The
    // site's own query (campaign tags and the like) is not passed to another site.
    if (found?.item.status === 'published' && found.item.externalUrl !== undefined) {
      return { status: 302, location: new URL(found.item.externalUrl).href, source: 'article' };
    }
    location = found?.moved === true ? routes.article(found.item) : undefined;
  } else {
    location = await movedPage(store, routes, match.slugs, read);
  }
  // An item that still reads as being at this path (a stale eventually
  // consistent read) would redirect to itself. A path URL is compared in its
  // normalized form, so a trailing slash or other spelling doesn't hide it.
  if (location === undefined || (normalizePath(location) ?? location) === bare) return undefined;
  return { status: 301, location: withQuery(safe(location), query), source: match.kind };
}

async function movedPage(
  store: ContentStore,
  routes: ContentRoutes,
  slugs: readonly string[],
  read: ReadOptions
): Promise<string | undefined> {
  if (slugs.length === 0 || slugs.length > MAX_PAGE_DEPTH || !slugs.every(isValidSlug)) {
    return undefined;
  }
  // Each slug under the page the one before it resolved to, so a moved
  // ancestor is followed as well as a moved page.
  const chain: Page[] = [];
  let parentId: string | undefined;
  let moved = false;
  for (const slug of slugs) {
    const found = await store.pages.resolveSlug(slug, parentId, read);
    if (found === undefined) return undefined;
    moved ||= found.moved;
    chain.push(found.item);
    parentId = found.item.id;
  }
  const page = chain[chain.length - 1];
  if (!moved || page?.status !== 'published') return undefined;
  const current = await slugsOf(store, page, chain, read);
  return current === undefined ? undefined : routes.page(page, current);
}

/**
 * The page's slugs and its ancestors' as they are now, from the top, or
 * undefined when an ancestor is gone or not published: its slug would reveal
 * a draft. The pages just resolved are used where they are the ancestors; a
 * page moved under another parent has its new ancestors read.
 */
async function slugsOf(
  store: ContentStore,
  page: Page,
  resolved: readonly Page[],
  read: ReadOptions
): Promise<string[] | undefined> {
  const known = new Map(resolved.map((item) => [item.id, item]));
  const slugs = [page.slug];
  const seen = new Set([page.id]);
  let parentId = page.parentId;
  while (parentId !== undefined) {
    if (seen.has(parentId) || seen.size >= MAX_PAGE_DEPTH) return undefined;
    seen.add(parentId);
    const parent = known.get(parentId) ?? (await store.pages.get(parentId, read))?.item;
    if (parent?.status !== 'published') return undefined;
    slugs.unshift(parent.slug);
    parentId = parent.parentId;
  }
  return slugs;
}

/** The target with the request's query added, before any fragment. */
function withQuery(target: string, query: string): string {
  if (query === '') return target;
  const hash = target.indexOf('#');
  const head = hash === -1 ? target : target.slice(0, hash);
  const fragment = hash === -1 ? '' : target.slice(hash);
  return `${head}${head.includes('?') ? '&' : '?'}${query}${fragment}`;
}

/** A URL from the host's routes, checked before it goes in a header. */
function safe(location: string): string {
  if (!LOCATION.test(location)) {
    throw new TypeError(
      `content-lambda: routes gave a URL that is not printable ASCII: ${JSON.stringify(location)}`
    );
  }
  return location;
}
