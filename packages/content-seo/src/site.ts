import {
  type Article,
  type Author,
  type Category,
  type ContentStatus,
  type Image,
  type Page,
  type Seo,
  type Tag,
  hasPage,
  sitePath,
} from '@bates-solutions/content-core';

/**
 * Where each kind of item lives on the site. Sites route differently (date
 * paths, legacy paths, a `/blog` prefix), so the library never builds a path
 * itself: the host does, here. Each builder returns an absolute URL on the
 * site's origin. Leave a builder out when the site has no such pages: that
 * kind is then never listed.
 *
 * `ancestors` are the item's parents, root first, from the items the caller
 * passed in, for nested paths such as `/about/team`.
 */
export interface SiteUrls {
  article?: ((article: Article) => string) | undefined;
  page?: ((page: Page, ancestors: Page[]) => string) | undefined;
  category?: ((category: Category, ancestors: Category[]) => string) | undefined;
  tag?: ((tag: Tag) => string) | undefined;
  author?: ((author: Author) => string) | undefined;
}

/** The site-wide settings every generator reads. */
export interface SiteConfig {
  /** The canonical origin, such as `https://example.com`: scheme and host, no path. */
  origin: string;
  /** The site's name, for feed titles and the publisher in structured data. */
  name: string;
  /** A BCP 47 language tag such as `en` or `en-CA`. */
  language?: string | undefined;
  /** Default description, when an item has none of its own. */
  description?: string | undefined;
  /** Default social image, when an item has none of its own. */
  image?: Image | undefined;
  /** The publisher's logo, for structured data. */
  logo?: Image | undefined;
  urls: SiteUrls;
}

/**
 * A `.` or `..` path segment, also percent-encoded (`%2e`), or an empty one
 * (`//`), none of which a canonical URL has: URL parsers resolve them away.
 */
const NON_CANONICAL_PATH = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|\/\//i;

/** Scheme, host and port of an origin, with an optional trailing slash. */
const ORIGIN_PARTS = /^(https?):\/\/[^/?#:]+(?::(\d+))?\/?$/;

/**
 * The origin without a trailing slash, once checked to be canonical: lower
 * case, no default port and no leading zeros in a port, as URL parsers write
 * it. Throws a RangeError otherwise, since no URL could match a non-canonical
 * origin's spelling and also be canonical itself.
 */
function canonicalOrigin(origin: string): string {
  const parts = ORIGIN_PARTS.exec(origin);
  const defaultPort = parts?.[1] === 'https' ? '443' : '80';
  const port = parts?.[2];
  if (
    parts === null ||
    origin !== origin.toLowerCase() ||
    port === defaultPort ||
    (port !== undefined && String(Number(port)) !== port)
  ) {
    throw new RangeError(
      `origin must be a lower-case http(s) origin with no default or zero-padded port, such as https://example.com, got ${origin}`
    );
  }
  return origin.endsWith('/') ? origin.slice(0, -1) : origin;
}

/**
 * Checks a URL a builder returned: it must be an absolute http(s) URL on the
 * site, in its canonical spelling. That is, it starts with `origin` (which
 * must itself be canonical), then a path starting with `/` (the home page is
 * `origin` plus `/`), with no `.`, `..` or empty path segments, plain or
 * percent-encoded, and no fragment. Anything else is a bug in the host's
 * builder, so it throws a RangeError naming the URL rather than publishing a
 * broken, off-site or duplicate link. Returns the URL unchanged: trailing
 * slashes and query order are the site's own choice.
 */
export function siteUrl(site: Pick<SiteConfig, 'origin'>, url: string): string {
  const origin = canonicalOrigin(site.origin);
  const rest = url.slice(origin.length);
  const query = rest.indexOf('?');
  const path = query === -1 ? rest : rest.slice(0, query);
  if (
    sitePath(url, site.origin) === undefined ||
    !url.startsWith(origin) ||
    !rest.startsWith('/') ||
    NON_CANONICAL_PATH.test(path) ||
    url.includes('#')
  ) {
    throw new RangeError(
      `URL must be an absolute URL on ${site.origin} in canonical form with no fragment, got ${url}`
    );
  }
  return url;
}

/** The part of an article or page the listing rule reads. */
export interface Listable {
  status: ContentStatus;
  seo?: Seo | undefined;
  /** Set on a link article, which has no page to list. */
  externalUrl?: string | undefined;
}

/**
 * True when an item belongs in feeds: published, not marked `seo.noindex`,
 * and with a page of its own (not a link article; see content-core's
 * `hasPage`). A sitemap also needs {@link isOwnCanonical}.
 */
export function isListed(item: Listable): boolean {
  return item.status === 'published' && item.seo?.noindex !== true && hasPage(item);
}

/** The part of an article or page the canonical override reads. */
export interface CanonicalSource {
  seo?: Seo | undefined;
}

/**
 * An item's canonical URL: its `seo.canonical` override when set, else `url`
 * (its page on this site). `url` is checked with {@link siteUrl} either way,
 * so a bad page URL throws even when the override hides it. The override is
 * not held to the site's origin: pointing elsewhere is what it is for. An
 * override naming the item's own page in another spelling (see
 * {@link isOwnCanonical}) gives `url`, so the head and the sitemap agree.
 */
export function canonicalUrl(
  site: Pick<SiteConfig, 'origin'>,
  item: CanonicalSource,
  url: string
): string {
  const own = siteUrl(site, url);
  const canonical = item.seo?.canonical;
  return canonical === undefined || isOwnCanonical(item, own) ? own : canonical;
}

/**
 * True when an item's canonical URL is its own page, `url`: no override, or
 * one naming the same URL. The scheme and host are compared ignoring case and
 * an explicit `:443`, and an empty path counts as `/`, so
 * `HTTPS://Example.com` matches `https://example.com/`; the path and query
 * must match exactly. Only such items belong in a sitemap.
 */
export function isOwnCanonical(item: CanonicalSource, url: string): boolean {
  const canonical = item.seo?.canonical;
  if (canonical === undefined) return true;
  const a = comparable(canonical);
  return a !== undefined && a === comparable(url);
}

/** Scheme and authority of an absolute URL, then everything after them. */
const URL_PARTS = /^([a-z][a-z\d+.-]*:\/\/[^/?#]*)(.*)$/is;

/**
 * A URL with its scheme and host lower-cased, a default https port dropped
 * and an empty path written as `/`; undefined when it isn't absolute.
 * Hand-rolled rather than `new URL`, which content-seo can't assume exists.
 */
function comparable(url: string): string | undefined {
  const [, authority = '', rest = ''] = URL_PARTS.exec(url) ?? [];
  if (authority === '') return undefined;
  const origin = authority.toLowerCase().replace(/^(https:\/\/[^/]*):443$/, '$1');
  return origin + (rest === '' || !rest.startsWith('/') ? `/${rest}` : rest);
}

/** The fields the title, description and image fallbacks read. */
export interface SeoSource {
  title: string;
  excerpt?: string | undefined;
  featuredImage?: Image | undefined;
  seo?: Seo | undefined;
}

/** The page title: the SEO override, else the item's own title. */
export function seoTitle(item: SeoSource): string {
  return item.seo?.title ?? item.title;
}

/** The description: the SEO override, else the excerpt, else the site's default. */
export function seoDescription(
  item: SeoSource,
  site: Pick<SiteConfig, 'description'>
): string | undefined {
  return item.seo?.description ?? item.excerpt ?? site.description;
}

/** The social image: the SEO override, else the featured image, else the site's default. */
export function seoImage(item: SeoSource, site: Pick<SiteConfig, 'image'>): Image | undefined {
  return item.seo?.image ?? item.featuredImage ?? site.image;
}
