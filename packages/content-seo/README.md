# @bates-solutions/content-seo

SEO output for the Bates Solutions content libraries: sitemaps, robots.txt, RSS feeds, head meta
and JSON-LD from content items. Plain TypeScript with no Node, DOM or framework dependency, so it
runs in Lambda, edge runtimes and browsers. It reads items you pass in and returns strings; it never
touches storage or routing.

```bash
npx jsr add @bates-solutions/content-seo   # Node
deno add jsr:@bates-solutions/content-seo  # Deno
```

## Site config

Every generator takes a `SiteConfig`. Your app owns its routes, so you give the URL builders, and
the library never makes up a path. `origin` is written the way URL parsers write it: lower case, no
default port and no leading zeros in a port. Each builder returns an absolute URL starting with `origin`, then a path starting
with `/` (the home page is `origin` plus `/`), in the canonical form you want listed. Anything else
(a relative path, another host, another scheme, a different host case or an explicit port, a `.`,
`..` or empty path segment, plain or percent-encoded, a fragment) throws a `RangeError`, so a
builder bug shows up in a test rather than in a search console. Trailing slashes and query order
are kept as the builder writes them. Leave a builder out when the site has no such pages, and that
kind is never listed.

```ts
import type { SiteConfig } from '@bates-solutions/content-seo';

const origin = 'https://example.com';

const site: SiteConfig = {
  origin,
  name: 'Example',
  language: 'en',
  description: 'Default description for items without one',
  urls: {
    article: (a) => `${origin}/blog/${a.slug}`,
    page: (p, ancestors) => `${origin}/${[...ancestors, p].map((x) => x.slug).join('/')}`,
    category: (c, ancestors) =>
      `${origin}/category/${[...ancestors, c].map((x) => x.slug).join('/')}`,
    tag: (t) => `${origin}/tag/${t.slug}`,
    author: (a) => `${origin}/author/${a.slug}`,
  },
};
```

`ancestors` are an item's parents, root first, for nested paths such as `/about/team`.

An item is **listed** (in feeds, and in sitemaps when its canonical URL is its own page) when it is published and not marked `seo.noindex`. `isListed` applies that rule; `seoTitle`, `seoDescription` and `seoImage` apply the
fallbacks every generator shares: the item's SEO override, then its own field, then the site default.

## Sitemaps

`sitemapEntries` turns content into entries: every listed article and page, and the archive of
every category, tag and author a published article references directly. Listed means published,
not `seo.noindex`, and with a page of its own: a link article (`externalUrl`, see content-core) is
left out of sitemaps, RSS and `feedArticles`, but still dates the archives it shows on. Don't call
`headMeta` or `articleJsonLd` for a link article; `headMeta` would mark it `noindex`. Articles and pages take
`lastmod` from `updatedAt`; an archive takes the newest `updatedAt` of its published articles. Pass
every page, published or not, so nested URLs can be built; a page or category whose parent chain is
broken is left out. Empty archives are left out unless you pass `includeEmptyTerms: true`.

```ts
import { renderSitemap, sitemapEntries } from '@bates-solutions/content-seo';

const entries = sitemapEntries(site, { articles, pages, categories, tags, authors });
entries.unshift({ loc: `${origin}/` }); // routes the content doesn't cover
const xml = renderSitemap(entries); // serve as /sitemap.xml
```

One sitemap file holds at most 50,000 URLs and 50 MiB, and `renderSitemap` throws past either.
For a larger site, `chunkSitemap` splits the entries into as few files as fit, and
`renderSitemapIndex` lists them:

```ts
import { chunkSitemap, renderSitemapIndex } from '@bates-solutions/content-seo';

const files = chunkSitemap(entries); // serve as /sitemap-1.xml, /sitemap-2.xml, ...
const index = renderSitemapIndex(files.map((_, i) => `${origin}/sitemap-${String(i + 1)}.xml`));
```

The output reads back with `parseSitemap` from
[`@bates-solutions/content-indexnow`](https://jsr.io/@bates-solutions/content-indexnow), so the
IndexNow sitemap diff works on it as is.

## RSS feeds

`renderRss` writes an RSS 2.0 feed of the newest listed articles, 20 by default (`limit`). Each item
has its title, link, a permalink `guid`, `pubDate` from `publishedAt` (`updatedAt` when unset), one
`dc:creator` per author and one `category` per category you pass, and a `description` from the same
fallback as `seoDescription`. Author and category ids with no match are skipped. Timestamps need a `Z` or `±hh:mm` offset, as content-core stores them; one without throws a `RangeError` rather than being read in the server's timezone. Titles and names write `&` and `<` as `&#x26;` and `&#x3C;`, as the RSS Best Practices Profile asks. The channel's
`lastBuildDate` is its newest item's date, not the clock, so the same content renders the same
bytes and caches well. `feed.link` and `feed.selfUrl` must be canonical URLs on the site's origin,
like every builder result.

```ts
import { renderRss } from '@bates-solutions/content-seo';

const xml = renderRss({
  site,
  feed: { title: site.name, link: `${origin}/`, selfUrl: `${origin}/feed.xml` },
  articles,
  authors,
  categories,
}); // serve as /feed.xml with Content-Type application/rss+xml
```

Descriptions are plain text, escaped so readers show `<` and `&` as typed. To send full posts, pass `html`, which returns an article's rendered
HTML; it goes in `content:encoded`, and an article it returns `undefined` for gets none.

A category, tag or author feed is the same call with that archive's articles, such as pages from an
`ArticleRepository` in `@bates-solutions/content-dynamodb`, and the archive as the channel. One page
may not fill the feed: it can hold noindex articles, which the feed leaves out, or come back short.
`feedArticles` keeps asking for the next page until it has `limit` listed articles (20 by default),
the source runs out, or it has fetched `maxPages` pages (5 by default), so a term full of noindex
articles can't page forever. It takes any source that returns `{ items, cursor }` with `items` as articles, newest first, and
has no dependency on a store. Build the links the way the archive's URL builder does; a nested
category needs its ancestors:

```ts
import { feedArticles, renderRss } from '@bates-solutions/content-seo';

const items = await feedArticles(async (cursor) => {
  const page = await articleRepo.listByTerm('tag', tag.id, { cursor });
  // The store wraps each article with its revision; the feed wants the article.
  return { items: page.items.map((stored) => stored.item), cursor: page.cursor };
});
const tagFeed = renderRss({
  site,
  feed: {
    title: `${site.name}: ${tag.name}`,
    link: `${origin}/tag/${tag.slug}`,
    selfUrl: `${origin}/tag/${tag.slug}/feed.xml`,
  },
  articles: items,
  authors,
  categories,
});
```

Point readers at each feed from the matching HTML page's `<head>`; the library leaves pages to you:

```html
<link
  rel="alternate"
  type="application/rss+xml"
  title="Example"
  href="https://example.com/feed.xml"
/>
```

## Head meta

`headMeta` returns everything a page's `<head>` needs as data, so any framework can render it: the
title, the canonical URL, the description, `robots: 'noindex'` for an article or page that isn't
listed (a draft preview, or `seo.noindex`), and the Open Graph and Twitter tags. Fields come from
the shared fallbacks. An article gets `og:type` article with `article:published_time`,
`article:modified_time` and one `article:author` per author (the author page URL, or the name when
the site has none); a page or any other page gets `og:type` website. With an image, the Twitter card
is `summary_large_image`.

```ts
import { headMeta } from '@bates-solutions/content-seo';

const head = headMeta({
  site,
  kind: 'article',
  item: article,
  authors,
  url: `${origin}/blog/${article.slug}`,
});
// <title>{head.title}</title>
// <link rel="canonical" href={head.canonical} />
// {head.description && <meta name="description" content={head.description} />}
// {head.robots && <meta name="robots" content={head.robots} />}
// {head.meta.map((tag) => <meta {...tag} />)}
```

For a page pass `kind: 'page'`; for the home page, an archive or anything else, `kind: 'website'`
with an optional `title` and `description` (the site's otherwise), and `noindex: true` for a page
such as internal search results. `url` must pass the same canonical check as every builder result.

An article or page with `seo.canonical` (see content-core), such as a syndicated post, uses it for
`head.canonical` and `og:url` instead of `url`, which is still checked. The item stays indexable,
and `sitemapEntries` leaves it out unless the override is its own URL, since a sitemap lists only
canonical URLs; it still dates its archives, and feeds keep it for readers. `canonicalUrl` and
`isOwnCanonical` apply these rules if you build a head or sitemap yourself.

## JSON-LD

`articleJsonLd` describes an article as `BlogPosting` (or `Article` or `NewsArticle` via `type`):
headline from the title fallback, cut to 110 characters; description and image from the fallbacks;
`datePublished` and `dateModified` in UTC; authors as `Person`, with `url` when the site has author
pages; the site as publisher, with `logo`; and the article's canonical URL (its `seo.canonical`,
else its page) as `url` and `mainEntityOfPage`.
`webSiteJsonLd` describes the site for the home page. Timestamps need an offset, as for feeds.

`breadcrumbJsonLd` turns a trail, root first and ending with the current page, into a
`BreadcrumbList`. `categoryCrumbs` builds the trail of a nested category and `pageCrumbs` that of a
page, each ending with the item itself; both give `undefined` when a parent is missing or the chain
loops, since the links would be wrong. For an article, append it to its category's trail. A trail
of fewer than two crumbs gives `undefined` too, since Google rejects one that short.

```ts
import {
  articleJsonLd,
  breadcrumbJsonLd,
  categoryCrumbs,
  jsonLdScript,
} from '@bates-solutions/content-seo';

const trail = categoryCrumbs(site, category, categories);
const breadcrumbs =
  trail &&
  breadcrumbJsonLd(site, [
    ...trail,
    { name: article.title, url: `${origin}/blog/${article.slug}` },
  ]);
const head = jsonLdScript([
  articleJsonLd({ site, article, authors }),
  ...(breadcrumbs ? [breadcrumbs] : []),
]);
```

`jsonLdScript` returns the whole `<script type="application/ld+json">` element, and
`serializeJsonLd` only its text (for a framework that renders the element itself). Both write `<`,
`>`, `&`, U+2028 and U+2029 as `\u` escapes, so no value can close the element.

## robots.txt

```ts
import { renderRobots } from '@bates-solutions/content-seo';

renderRobots({ disallow: ['/admin'], sitemaps: [`${origin}/sitemap.xml`] });
// User-agent: *
// Disallow: /admin
//
// Sitemap: https://example.com/sitemap.xml
```

With no rules it allows everything. A path must start with `/`. Whitespace, control characters and
`#` (which starts a comment in robots.txt, and would cut a rule short) throw in any value, so input
can't add rules of its own or widen one: percent-encode them (`%20`, `%23`) instead.

Made by [Bates Solutions](https://bates-solutions.com/?utm_source=jsr&utm_medium=readme&utm_campaign=content-seo).
