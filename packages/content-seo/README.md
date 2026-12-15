# @bates-solutions/content-seo

SEO output for the Bates Solutions content libraries: sitemaps and robots.txt from content items.
RSS feeds and JSON-LD follow. Plain TypeScript with no Node, DOM or framework dependency, so it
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

An item is **listed** (in sitemaps, and later feeds) when it is published and not marked
`seo.noindex`. `isListed` applies that rule; `seoTitle`, `seoDescription` and `seoImage` apply the
fallbacks the generators share: the item's SEO override, then its own field, then the site default.

## Sitemaps

`sitemapEntries` turns content into entries: every listed article and page, and the archive of
every category, tag and author a published article references directly. Articles and pages take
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
