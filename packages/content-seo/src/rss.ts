import {
  type Article,
  type Author,
  type Category,
  toUtcTimestamp,
} from '@bates-solutions/content-core';
import { type SiteConfig, isListed, seoDescription, seoTitle, siteUrl } from './site.js';
import { XML_DECLARATION, escapeXml, textElement, xmlText } from './xml.js';

/** The channel a feed describes: the site, or one category, tag or author archive. */
export interface FeedChannel {
  /** Channel title, such as the site name or "Site: Category". */
  title: string;
  /** The HTML page the feed mirrors, such as the home page or the archive. */
  link: string;
  /** Where this feed is served, written as the `atom:link rel="self"`. */
  selfUrl: string;
  /** Channel description. Defaults to the site's description, then the title. */
  description?: string | undefined;
}

export interface RssOptions {
  site: SiteConfig;
  feed: FeedChannel;
  /** Candidate articles, in any order; only listed ones are written. */
  articles: readonly Article[];
  /** Authors to name in `dc:creator`; ids with no match are skipped. */
  authors?: readonly Author[] | undefined;
  /** Categories to name in `category`; ids with no match are skipped. */
  categories?: readonly Category[] | undefined;
  /** Most items to write, newest first. Default 20. */
  limit?: number | undefined;
  /** The article's full HTML, written as `content:encoded`. Leave out to send only descriptions. */
  html?: ((article: Article) => string | undefined) | undefined;
}

/** Default number of items in a feed. */
export const DEFAULT_FEED_LIMIT = 20;

const NAMESPACES = [
  'xmlns:atom="http://www.w3.org/2005/Atom"',
  'xmlns:content="http://purl.org/rss/1.0/modules/content/"',
  'xmlns:dc="http://purl.org/dc/elements/1.1/"',
].join(' ');

/**
 * An RFC 822 date, as RSS 2.0 wants, in GMT: `Tue, 01 Dec 2026 10:00:00 GMT`.
 * Throws a `RangeError` for a timestamp that doesn't parse.
 */
export function rfc822Date(timestamp: string): string {
  return new Date(timeOf(timestamp)).toUTCString();
}

/**
 * Milliseconds for an ISO 8601 timestamp with a `Z` or `±hh:mm` offset. A time
 * without one would be read in the server's timezone and change the output
 * from host to host, so it throws a `RangeError` like any other bad value.
 */
function timeOf(timestamp: string): number {
  const utc = toUtcTimestamp(timestamp);
  if (utc === undefined) {
    throw new RangeError(`Not an ISO 8601 timestamp with an offset: ${timestamp}`);
  }
  return Date.parse(utc);
}

/**
 * A plain-text element, with `&` and `<` as hexadecimal references: the RSS
 * Best Practices Profile asks for them, since some readers treat titles and
 * names as HTML.
 */
function plainElement(name: string, text: string): string {
  return textElement(name, text).replaceAll('&amp;', '&#x26;').replaceAll('&lt;', '&#x3C;');
}

/** The date an item is dated by: when it was published, else when it last changed. */
const itemDate = (article: Article): string => article.publishedAt ?? article.updatedAt;

/**
 * Plain text as the HTML an RSS `description` holds, so readers show `<` and
 * `&` as typed instead of parsing them as markup. The result is then escaped
 * again as XML.
 */
function htmlText(text: string): string {
  return text.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
}

/** Text inside a CDATA section; a `]]>` in it is split across two sections. */
function cdata(text: string): string {
  return `<![CDATA[${xmlText(text).replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;
}

/**
 * An RSS 2.0 feed of the newest listed articles. Every link goes through
 * {@link siteUrl}, so a builder bug throws instead of shipping a bad feed.
 * `lastBuildDate` is the newest item's date, so the same content always
 * renders the same bytes.
 */
export function renderRss(options: RssOptions): string {
  const { site, feed, html } = options;
  const limit = options.limit ?? DEFAULT_FEED_LIMIT;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError(`Feed limit must be a whole number, got ${String(limit)}`);
  }
  const articleUrl = site.urls.article;
  if (articleUrl === undefined) throw new TypeError('An RSS feed needs site.urls.article');

  const link = siteUrl(site, feed.link);
  const selfUrl = siteUrl(site, feed.selfUrl);
  const authorNames = new Map((options.authors ?? []).map((a) => [a.id, a.name]));
  const categoryNames = new Map((options.categories ?? []).map((c) => [c.id, c.name]));

  const dated = options.articles
    .filter(isListed)
    .map((article) => ({ article, ms: timeOf(itemDate(article)) }));
  const items = dated
    .sort((a, b) => b.ms - a.ms || (a.article.id < b.article.id ? -1 : 1))
    .slice(0, limit)
    .map(({ article }) => article);

  const channel = [
    plainElement('title', feed.title),
    textElement('link', link),
    textElement('description', feed.description ?? site.description ?? feed.title),
    `<atom:link href="${escapeXml(selfUrl)}" rel="self" type="application/rss+xml"/>`,
  ];
  if (site.language !== undefined) channel.push(textElement('language', site.language));
  const newest = items[0];
  if (newest !== undefined)
    channel.push(textElement('lastBuildDate', rfc822Date(itemDate(newest))));

  const body = items.map((article) => {
    const url = siteUrl(site, articleUrl(article));
    const lines = [
      plainElement('title', seoTitle(article)),
      textElement('link', url),
      `<guid isPermaLink="true">${escapeXml(url)}</guid>`,
      textElement('pubDate', rfc822Date(itemDate(article))),
    ];
    for (const id of article.authorIds) {
      const name = authorNames.get(id);
      if (name !== undefined) lines.push(plainElement('dc:creator', name));
    }
    for (const id of article.categoryIds) {
      const name = categoryNames.get(id);
      if (name !== undefined) lines.push(plainElement('category', name));
    }
    const description = seoDescription(article, site);
    if (description !== undefined) {
      lines.push(textElement('description', htmlText(description)));
    }
    const content = html?.(article);
    if (content !== undefined) lines.push(`<content:encoded>${cdata(content)}</content:encoded>`);
    return `<item>\n${lines.map((l) => `  ${l}`).join('\n')}\n</item>`;
  });

  return [
    XML_DECLARATION,
    `<rss version="2.0" ${NAMESPACES}>`,
    '<channel>',
    ...channel,
    ...body,
    '</channel>',
    '</rss>',
    '',
  ].join('\n');
}
