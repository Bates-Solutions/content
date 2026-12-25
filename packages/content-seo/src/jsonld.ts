import {
  type Article,
  type Author,
  type Category,
  type Image,
  type Page,
  categoryAncestors,
  requireUtcTimestamp,
} from '@bates-solutions/content-core';
import {
  type SiteConfig,
  canonicalUrl,
  seoDescription,
  seoImage,
  seoTitle,
  siteUrl,
} from './site.js';

/** A JSON-LD node: plain data, ready for {@link jsonLdScript}. */
export type JsonLd = Record<string, unknown>;

const CONTEXT = 'https://schema.org';

/** The schema.org types an article can take. */
export type ArticleType = 'Article' | 'BlogPosting' | 'NewsArticle';

/** Longest headline Google's article structured data shows, in characters. */
export const MAX_HEADLINE_LENGTH = 110;

export interface ArticleJsonLdOptions {
  site: SiteConfig;
  article: Article;
  /** Authors to name; ids with no match are skipped. */
  authors?: readonly Author[] | undefined;
  /** The article's URL. Defaults to `site.urls.article`. */
  url?: string | undefined;
  /** Default `BlogPosting`. */
  type?: ArticleType | undefined;
}

/** One step of a breadcrumb trail. */
export interface Crumb {
  name: string;
  url: string;
}

/** Drops keys whose value is undefined, so the JSON has no empty fields. */
function compact(node: Record<string, unknown>): JsonLd {
  return Object.fromEntries(Object.entries(node).filter(([, value]) => value !== undefined));
}

/** The headline, cut to {@link MAX_HEADLINE_LENGTH} characters with an ellipsis. */
export function headline(title: string): string {
  const chars = Array.from(title);
  if (chars.length <= MAX_HEADLINE_LENGTH) return title;
  return `${chars
    .slice(0, MAX_HEADLINE_LENGTH - 1)
    .join('')
    .trimEnd()}…`;
}

function imageObject(image: Image | undefined): JsonLd | undefined {
  if (image === undefined) return undefined;
  return compact({
    '@type': 'ImageObject',
    url: image.url,
    width: image.width,
    height: image.height,
  });
}

/** The site's home page: its origin with a `/` path. */
function homeUrl(site: SiteConfig): string {
  return siteUrl(site, `${site.origin.replace(/\/$/, '')}/`);
}

function publisher(site: SiteConfig): JsonLd {
  return compact({
    '@type': 'Organization',
    name: site.name,
    url: homeUrl(site),
    logo: imageObject(site.logo),
  });
}

/**
 * An article's JSON-LD: headline, description and image from the shared
 * fallbacks, authors as `Person` (with `url` when the site has author pages),
 * dates in UTC, the site as publisher, and the article's canonical URL (its
 * `seo.canonical` unless it names its own page, else that page) as `url` and
 * `mainEntityOfPage`. Dates without an offset throw a `RangeError`.
 */
export function articleJsonLd(options: ArticleJsonLdOptions): JsonLd {
  const { site, article } = options;
  const build = site.urls.article;
  const given = options.url ?? build?.(article);
  if (given === undefined) {
    throw new TypeError('articleJsonLd needs a url or site.urls.article');
  }
  const url = canonicalUrl(site, article, given);
  const byId = new Map((options.authors ?? []).map((a) => [a.id, a]));
  const authorUrl = site.urls.author;
  const authors = article.authorIds.flatMap((id) => {
    const author = byId.get(id);
    if (author === undefined) return [];
    return [
      compact({
        '@type': 'Person',
        name: author.name,
        url: authorUrl === undefined ? undefined : siteUrl(site, authorUrl(author)),
      }),
    ];
  });
  const image = seoImage(article, site);

  return compact({
    '@context': CONTEXT,
    '@type': options.type ?? 'BlogPosting',
    headline: headline(seoTitle(article)),
    description: seoDescription(article, site),
    image: image === undefined ? undefined : [image.url],
    datePublished:
      article.publishedAt === undefined
        ? undefined
        : requireUtcTimestamp(article.publishedAt, 'publishedAt'),
    dateModified: requireUtcTimestamp(article.updatedAt, 'updatedAt'),
    author: authors.length === 0 ? undefined : authors,
    publisher: publisher(site),
    mainEntityOfPage: { '@type': 'WebPage', '@id': url },
    url,
    inLanguage: site.language,
  });
}

/** The site's own JSON-LD, for the home page: name, URL, description and publisher. */
export function webSiteJsonLd(site: SiteConfig): JsonLd {
  return compact({
    '@context': CONTEXT,
    '@type': 'WebSite',
    name: site.name,
    url: homeUrl(site),
    description: site.description,
    inLanguage: site.language,
    publisher: publisher(site),
  });
}

/** Fewest items a `BreadcrumbList` needs for Google to show it. */
export const MIN_BREADCRUMB_ITEMS = 2;

/**
 * A `BreadcrumbList` from a trail, root first, ending with the current page.
 * Every URL must pass {@link siteUrl}. {@link categoryCrumbs} and
 * {@link pageCrumbs} already end with the category or page itself; for an
 * article, append the article to its category's trail. Undefined for a trail
 * shorter than {@link MIN_BREADCRUMB_ITEMS}, which Google rejects: leave the
 * breadcrumbs out of the page then.
 */
export function breadcrumbJsonLd(site: SiteConfig, trail: readonly Crumb[]): JsonLd | undefined {
  if (trail.length < MIN_BREADCRUMB_ITEMS) return undefined;
  return {
    '@context': CONTEXT,
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((crumb, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: crumb.name,
      item: siteUrl(site, crumb.url),
    })),
  };
}

/**
 * A category's trail, root category first and the category itself last.
 * Undefined when the site has no category pages, or when a parent is missing
 * or the chain loops, since the URLs would be wrong.
 */
export function categoryCrumbs(
  site: SiteConfig,
  category: Category,
  categories: readonly Category[]
): Crumb[] | undefined {
  const build = site.urls.category;
  if (build === undefined) return undefined;
  const byId = new Map(categories.map((c) => [c.id, c]));
  byId.set(category.id, category);
  const ids = categoryAncestors((id) => byId.get(id), category.id).reverse();
  const chain: Category[] = [];
  for (const id of ids) {
    const parent = byId.get(id);
    if (parent === undefined) return undefined;
    chain.push(parent);
  }
  // categoryAncestors stops early at a loop or a missing parent; a whole
  // chain ends at a root.
  if ((chain[0] ?? category).parentId !== undefined) return undefined;
  chain.push(category);
  return chain.map((c, i) => ({ name: c.name, url: build(c, chain.slice(0, i)) }));
}

/**
 * A page's trail, root page first and the page itself last. Pass every page,
 * published or not, so parents can be found. Undefined when the site has no
 * page URLs, or when a parent is missing or the chain loops.
 */
export function pageCrumbs(
  site: SiteConfig,
  page: Page,
  pages: readonly Page[]
): Crumb[] | undefined {
  const build = site.urls.page;
  if (build === undefined) return undefined;
  const byId = new Map(pages.map((p) => [p.id, p]));
  const chain: Page[] = [page];
  const seen = new Set([page.id]);
  for (let parentId = page.parentId; parentId !== undefined;) {
    const parent = byId.get(parentId);
    if (parent === undefined || seen.has(parentId)) return undefined;
    seen.add(parentId);
    chain.unshift(parent);
    parentId = parent.parentId;
  }
  return chain.map((p, i) => ({ name: seoTitle(p), url: build(p, chain.slice(0, i)) }));
}

const SCRIPT_UNSAFE = /[<>&\u2028\u2029]/g;

/**
 * JSON-LD as the text of a `<script type="application/ld+json">` element:
 * `<`, `>`, `&`, U+2028 and U+2029 written as `\u` escapes, so no value can
 * close the element or open a comment. Parses back to the same value.
 */
export function serializeJsonLd(value: JsonLd | readonly JsonLd[]): string {
  return JSON.stringify(value).replace(
    SCRIPT_UNSAFE,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/** A whole `<script type="application/ld+json">` element for the page head. */
export function jsonLdScript(value: JsonLd | readonly JsonLd[]): string {
  return `<script type="application/ld+json">${serializeJsonLd(value)}</script>`;
}
