import {
  type Article,
  type Author,
  type Page,
  requireUtcTimestamp,
} from '@bates-solutions/content-core';
import {
  type SiteConfig,
  canonicalUrl,
  isListed,
  seoDescription,
  seoImage,
  seoTitle,
  siteUrl,
} from './site.js';

/** One `<meta>` tag: Open Graph uses `property`, Twitter and the rest use `name`. */
export type MetaTag = { property: string; content: string } | { name: string; content: string };

/** Everything a page's `<head>` needs, as data; bindings render it. */
export interface HeadMeta {
  /** For `<title>`. */
  title: string;
  /** For `<link rel="canonical">`: the item's `seo.canonical` when set, else `url`. */
  canonical: string;
  /** For `<meta name="description">`, when there is one. */
  description?: string;
  /** For `<meta name="robots">`: `noindex` for an item that isn't listed. */
  robots?: 'noindex';
  /** Open Graph and Twitter tags, in order. */
  meta: MetaTag[];
}

interface Common {
  site: SiteConfig;
  /**
   * The page's own URL; it must pass `siteUrl`. It is the canonical URL
   * unless an article or page sets `seo.canonical`.
   */
  url: string;
}

/** An article page: `og:type` article, with its dates and authors. */
export interface ArticleHead extends Common {
  kind: 'article';
  item: Article;
  /** Authors for `article:author`; ids with no match are skipped. */
  authors?: readonly Author[] | undefined;
}

/** A content page: `og:type` website. */
export interface PageHead extends Common {
  kind: 'page';
  item: Page;
}

/**
 * Any other page (the home page, an archive, a search page): `og:type`
 * website, with the title and description given or the site's.
 */
export interface WebsiteHead extends Common {
  kind: 'website';
  title?: string | undefined;
  description?: string | undefined;
  /** Keep the page out of search, such as internal search results. */
  noindex?: boolean | undefined;
}

export type HeadMetaInput = ArticleHead | PageHead | WebsiteHead;

const property = (name: string, content: string): MetaTag => ({ property: name, content });
const named = (name: string, content: string): MetaTag => ({ name, content });

/**
 * The head of a page as data: title, canonical URL, description, robots, and
 * Open Graph and Twitter tags. Fields come from the shared fallbacks (the
 * item's SEO override, then its own field, then the site default). An article
 * or page that isn't listed (not published, or `seo.noindex`) gets
 * `robots: 'noindex'`, so previews stay out of search. An article or page with
 * `seo.canonical` uses it for the canonical link and `og:url`; it stays
 * indexable, as search engines expect of a syndicated copy.
 */
export function headMeta(input: HeadMetaInput): HeadMeta {
  const { site } = input;
  const canonical =
    input.kind === 'website' ? siteUrl(site, input.url) : canonicalUrl(site, input.item, input.url);

  let title: string;
  let description: string | undefined;
  let noindex: boolean;
  let image = site.image;
  const extra: MetaTag[] = [];
  if (input.kind === 'website') {
    title = input.title ?? site.name;
    description = input.description ?? site.description;
    noindex = input.noindex === true;
  } else {
    const { item } = input;
    title = seoTitle(item);
    description = seoDescription(item, site);
    noindex = !isListed(item);
    image = seoImage(item, site);
    if (input.kind === 'article') {
      const article = input.item;
      if (article.publishedAt !== undefined) {
        extra.push(
          property(
            'article:published_time',
            requireUtcTimestamp(article.publishedAt, 'publishedAt')
          )
        );
      }
      extra.push(
        property('article:modified_time', requireUtcTimestamp(article.updatedAt, 'updatedAt'))
      );
      const byId = new Map((input.authors ?? []).map((a) => [a.id, a]));
      const authorUrl = site.urls.author;
      for (const id of article.authorIds) {
        const author = byId.get(id);
        if (author === undefined) continue;
        const content = authorUrl === undefined ? author.name : siteUrl(site, authorUrl(author));
        extra.push(property('article:author', content));
      }
    }
  }

  const meta: MetaTag[] = [
    property('og:type', input.kind === 'article' ? 'article' : 'website'),
    property('og:title', title),
    property('og:url', canonical),
    property('og:site_name', site.name),
  ];
  if (description !== undefined) meta.push(property('og:description', description));
  if (image !== undefined) {
    meta.push(property('og:image', image.url));
    if (image.width !== undefined) meta.push(property('og:image:width', String(image.width)));
    if (image.height !== undefined) meta.push(property('og:image:height', String(image.height)));
    if (image.alt !== '') meta.push(property('og:image:alt', image.alt));
  }
  meta.push(...extra);
  meta.push(named('twitter:card', image === undefined ? 'summary' : 'summary_large_image'));
  meta.push(named('twitter:title', title));
  if (description !== undefined) meta.push(named('twitter:description', description));
  if (image !== undefined) {
    meta.push(named('twitter:image', image.url));
    if (image.alt !== '') meta.push(named('twitter:image:alt', image.alt));
  }

  const head: HeadMeta = { title, canonical, meta };
  if (description !== undefined) head.description = description;
  if (noindex) head.robots = 'noindex';
  return head;
}
