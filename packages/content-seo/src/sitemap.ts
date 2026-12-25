import type { Article, Author, Category, Page, Tag } from '@bates-solutions/content-core';
import { type SiteConfig, isListed, isOwnCanonical, siteUrl } from './site.js';
import { XML_DECLARATION, escapeXml, textElement, utf8Length } from './xml.js';

/** Most URLs one sitemap file may list (sitemaps.org). */
export const MAX_SITEMAP_URLS = 50_000;
/** Largest one sitemap file may be, uncompressed (sitemaps.org): 50 MiB. */
export const MAX_SITEMAP_BYTES = 50 * 1024 * 1024;

const NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';

/** One `<url>` (or, in an index, `<sitemap>`) entry. */
export interface SitemapEntry {
  /** An absolute URL. */
  loc: string;
  /** When the page last changed: an ISO 8601 timestamp. */
  lastmod?: string | undefined;
}

/** The items a sitemap is built from, as read from the store. */
export interface SitemapSources {
  articles?: readonly Article[] | undefined;
  /** Every page, published or not: unpublished parents are still needed for nested URLs. */
  pages?: readonly Page[] | undefined;
  categories?: readonly Category[] | undefined;
  tags?: readonly Tag[] | undefined;
  authors?: readonly Author[] | undefined;
  /**
   * List term archives (categories, tags, authors) no published article
   * references. Off by default: an empty archive is a thin page that search
   * engines rank poorly.
   */
  includeEmptyTerms?: boolean | undefined;
}

/**
 * The sitemap entries for a site's content: every listed article and page
 * (published, not `noindex`) whose canonical URL is its own page, and the
 * archive of every term a published article references directly, for each
 * kind the site has a URL builder for. An item whose `seo.canonical` names
 * another URL, on this site or another, is left out: a sitemap lists only
 * canonical URLs. It still counts toward its terms' archives.
 *
 * Articles and pages take `lastmod` from `updatedAt`; a term archive takes the
 * newest `updatedAt` among its published articles. A page or category whose
 * parent chain is broken (a parent missing from the input, or a cycle) is left
 * out, since its URL can't be built. Duplicate URLs are listed once, with the
 * newest `lastmod`. Add the home page and other routes the content doesn't
 * cover to the result yourself.
 *
 * Throws a RangeError when a URL builder returns a URL off the site or not in
 * canonical form, or the origin isn't canonical (see {@link siteUrl}).
 */
export function sitemapEntries(site: SiteConfig, sources: SitemapSources): SitemapEntry[] {
  const { urls } = site;
  const entries = new Map<string, string | undefined>();
  const add = (url: string, lastmod: string | undefined): void => {
    const loc = siteUrl(site, url);
    entries.set(loc, newest(entries.get(loc), lastmod));
  };

  const articles = sources.articles ?? [];
  if (urls.article !== undefined) {
    for (const article of articles) {
      if (!isListed(article)) continue;
      const url = urls.article(article);
      if (isOwnCanonical(article, siteUrl(site, url))) add(url, article.updatedAt);
    }
  }

  if (urls.page !== undefined) {
    const pages = sources.pages ?? [];
    const byId = new Map(pages.map((page) => [page.id, page]));
    for (const page of pages) {
      if (!isListed(page)) continue;
      const ancestors = ancestorsOf(byId, page);
      if (ancestors === undefined) continue;
      const url = urls.page(page, ancestors);
      if (isOwnCanonical(page, siteUrl(site, url))) add(url, page.updatedAt);
    }
  }

  // A term archive lists published articles, noindex or not.
  const published = articles.filter((article) => article.status === 'published');
  const activity = (ids: (article: Article) => readonly string[]): Map<string, string> => {
    const latest = new Map<string, string>();
    for (const article of published) {
      for (const id of ids(article)) {
        latest.set(id, newest(latest.get(id), article.updatedAt) ?? article.updatedAt);
      }
    }
    return latest;
  };
  const includeEmpty = sources.includeEmptyTerms === true;
  const addTerms = <T extends { id: string }>(
    terms: readonly T[] | undefined,
    ids: (article: Article) => readonly string[],
    url: (term: T) => string | undefined
  ): void => {
    const latest = activity(ids);
    for (const term of terms ?? []) {
      const lastmod = latest.get(term.id);
      if (lastmod === undefined && !includeEmpty) continue;
      const termUrl = url(term);
      if (termUrl !== undefined) add(termUrl, lastmod);
    }
  };

  const { category, tag, author } = urls;
  if (category !== undefined) {
    const categories = sources.categories ?? [];
    const byId = new Map(categories.map((c) => [c.id, c]));
    addTerms(
      categories,
      (a) => a.categoryIds,
      (c) => {
        const ancestors = ancestorsOf(byId, c);
        return ancestors === undefined ? undefined : category(c, ancestors);
      }
    );
  }
  if (tag !== undefined) addTerms(sources.tags, (a) => a.tagIds, tag);
  if (author !== undefined) addTerms(sources.authors, (a) => a.authorIds, author);

  return [...entries].map(([loc, lastmod]) => (lastmod === undefined ? { loc } : { loc, lastmod }));
}

/** An item's parents, root first, or undefined when a parent is missing or the chain loops. */
function ancestorsOf<T extends { id: string; parentId?: string | undefined }>(
  byId: ReadonlyMap<string, T>,
  item: T
): T[] | undefined {
  const ancestors: T[] = [];
  const seen = new Set([item.id]);
  for (let parentId = item.parentId; parentId !== undefined;) {
    const parent = byId.get(parentId);
    if (parent === undefined || seen.has(parentId)) return undefined;
    seen.add(parentId);
    ancestors.unshift(parent);
    parentId = parent.parentId;
  }
  return ancestors;
}

/** The later of two ISO 8601 timestamps, compared as instants. */
function newest(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

function urlElement(entry: SitemapEntry, name: 'url' | 'sitemap'): string {
  const lastmod = entry.lastmod === undefined ? '' : textElement('lastmod', entry.lastmod);
  return `  <${name}>${textElement('loc', entry.loc)}${lastmod}</${name}>\n`;
}

function wrap(root: 'urlset' | 'sitemapindex', body: string): string {
  return `${XML_DECLARATION}\n<${root} xmlns="${escapeXml(NAMESPACE)}">\n${body}</${root}>\n`;
}

/**
 * One sitemap file (`<urlset>`). Throws a RangeError past
 * {@link MAX_SITEMAP_URLS} entries or {@link MAX_SITEMAP_BYTES}: split a large
 * site with {@link chunkSitemap}.
 */
export function renderSitemap(entries: readonly SitemapEntry[]): string {
  if (entries.length > MAX_SITEMAP_URLS) {
    throw new RangeError(
      `A sitemap lists at most ${String(MAX_SITEMAP_URLS)} URLs, got ${String(entries.length)}: use chunkSitemap`
    );
  }
  const xml = wrap('urlset', entries.map((e) => urlElement(e, 'url')).join(''));
  if (utf8Length(xml) > MAX_SITEMAP_BYTES) {
    throw new RangeError('A sitemap is at most 50 MiB: use chunkSitemap');
  }
  return xml;
}

export interface ChunkOptions {
  /** Most URLs per file, at most {@link MAX_SITEMAP_URLS} (the default). */
  maxUrls?: number | undefined;
  /** Largest file in bytes, at most {@link MAX_SITEMAP_BYTES} (the default). */
  maxBytes?: number | undefined;
}

/**
 * Splits entries into as few sitemap files as the limits allow, in order, and
 * renders each. Serve them at URLs of your choice and list those URLs with
 * {@link renderSitemapIndex}. Always returns at least one file. Throws a
 * RangeError for limits out of range, or for one entry too large for a file
 * on its own.
 */
export function chunkSitemap(
  entries: readonly SitemapEntry[],
  options: ChunkOptions = {}
): string[] {
  const maxUrls = options.maxUrls ?? MAX_SITEMAP_URLS;
  const maxBytes = options.maxBytes ?? MAX_SITEMAP_BYTES;
  if (!Number.isInteger(maxUrls) || maxUrls < 1 || maxUrls > MAX_SITEMAP_URLS) {
    throw new RangeError(`maxUrls must be an integer from 1 to ${String(MAX_SITEMAP_URLS)}`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SITEMAP_BYTES) {
    throw new RangeError(`maxBytes must be an integer from 1 to ${String(MAX_SITEMAP_BYTES)}`);
  }

  const overhead = utf8Length(wrap('urlset', ''));
  const files: string[] = [];
  let body: string[] = [];
  let bytes = overhead;
  for (const entry of entries) {
    const element = urlElement(entry, 'url');
    const size = utf8Length(element);
    if (overhead + size > maxBytes) {
      throw new RangeError(`The sitemap entry for ${entry.loc} is larger than maxBytes on its own`);
    }
    if (body.length === maxUrls || bytes + size > maxBytes) {
      files.push(wrap('urlset', body.join('')));
      body = [];
      bytes = overhead;
    }
    body.push(element);
    bytes += size;
  }
  files.push(wrap('urlset', body.join('')));
  return files;
}

/**
 * A sitemap index (`<sitemapindex>`) listing sitemap files by URL. Throws a
 * RangeError past {@link MAX_SITEMAP_URLS} files.
 */
export function renderSitemapIndex(sitemaps: readonly (string | SitemapEntry)[]): string {
  if (sitemaps.length > MAX_SITEMAP_URLS) {
    throw new RangeError(
      `A sitemap index lists at most ${String(MAX_SITEMAP_URLS)} sitemaps, got ${String(sitemaps.length)}`
    );
  }
  const body = sitemaps
    .map((s) => urlElement(typeof s === 'string' ? { loc: s } : s, 'sitemap'))
    .join('');
  return wrap('sitemapindex', body);
}
