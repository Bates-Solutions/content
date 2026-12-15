import {
  type Article,
  type Author,
  type Category,
  type ContentStatus,
  type Image,
  type Page,
  type Seo,
  type Tag,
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
 * Checks a URL a builder returned: it must be an absolute http(s) URL on the
 * site's origin, with the origin's scheme and no fragment. Anything else is a
 * bug in the host's builder, so it throws a RangeError naming the URL rather
 * than publishing a broken or off-site link. Returns the URL unchanged.
 */
export function siteUrl(site: Pick<SiteConfig, 'origin'>, url: string): string {
  const scheme = (value: string): string => value.slice(0, value.indexOf(':')).toLowerCase();
  if (
    sitePath(url, site.origin) === undefined ||
    scheme(url) !== scheme(site.origin) ||
    url.includes('#')
  ) {
    throw new RangeError(
      `URL must be an absolute URL on ${site.origin} with no fragment, got ${url}`
    );
  }
  return url;
}

/** The part of an article or page the listing rule reads. */
export interface Listable {
  status: ContentStatus;
  seo?: Seo | undefined;
}

/**
 * True when an item belongs in sitemaps and feeds: published, and not marked
 * `seo.noindex`.
 */
export function isListed(item: Listable): boolean {
  return item.status === 'published' && item.seo?.noindex !== true;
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
