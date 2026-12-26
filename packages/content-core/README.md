# @bates-solutions/content-core

The runtime-neutral core of the Bates Solutions content libraries: the content model, slug rules
and editorial workflow. Plain TypeScript with no Node, DOM or framework dependency, so it runs in
Lambda, edge runtimes and browsers.

```ts
import { isValidSlug, slugify } from '@bates-solutions/content-core';

slugify('Café crème: a guide'); // 'cafe-creme-a-guide'
isValidSlug('cafe-creme-a-guide'); // true
```

```bash
npx jsr add @bates-solutions/content-core   # Node
deno add jsr:@bates-solutions/content-core  # Deno
```

The schemas are [zod](https://zod.dev) 4 objects. Installed from JSR, zod comes in as a regular
dependency (`^4.0.0`), which npm shares with your app's own zod 4: keep the app on zod 4 so there
is one copy, and import `z` from it. The schemas keep their zod types, so a host can build on them
with `.extend()`:

```ts
import { articleSchema } from '@bates-solutions/content-core';
import { z } from 'zod';

const siteArticleSchema = articleSchema.extend({ legacyId: z.string() });
```

To store data of the site's own with an article or page, use `fields` (below): the storage package
parses items with the library schemas, so keys added with `.extend()` aren't stored.

## Titles with no Latin letters

A title with no Latin letters (`日本語`, or only emoji) leaves nothing to slug, so `slugify` returns
`''`. Pass a `fallback`, typically the item's id, for that case, and a `transliterate` function if
you want readable slugs for other scripts. content-core ships no transliteration tables; bring a
package such as `any-ascii`:

```ts
import anyAscii from 'any-ascii';

slugify('日本語', { fallback: '01JG5XQ0A4' }); // '01jg5xq0a4'
slugify('Привет, мир', { transliterate: anyAscii }); // 'privet-mir'
```

Since `slugify` takes options as its second argument, pass it to `map` through an arrow,
`titles.map((title) => slugify(title))`: `titles.map(slugify)` hands it the index and no longer
type-checks.

## Link articles

An article with `externalUrl` is a link to an outside article, such as a press mention. It shows in
lists and archives like any article, but has no page of its own: `hasPage(article)` is false, and
content-seo leaves it out of sitemaps, RSS and `feedArticles`. The URL must be absolute and https.
Its `body` is still required but is never rendered, so an empty doc
(`{ type: 'doc', content: [] }`) will do. Pages have no `externalUrl`.

```ts
import { hasPage } from '@bates-solutions/content-core';

const href = hasPage(article) ? `/blog/${article.slug}` : article.externalUrl;
```

## Canonical override

`seo.canonical` names an article's or page's canonical URL when it isn't the item's own page,
such as a post syndicated from another site. It must be absolute and https with no fragment, with spaces and
quotes percent-encoded, and may point at this site or another. content-seo uses it for the canonical link, `og:url` and JSON-LD, and leaves the
item out of sitemaps; feeds still carry it. A link article has no page, so its `canonical` is unused.

## Site fields

Articles and pages have an optional `fields` object for the site's own data: a recipe, linked
products, extra images. Its shape is the site's, set by a schema the site gives the storage
package, which checks `fields` on every write. content-core checks only that it is JSON:

- a plain object of strings, numbers, booleans, `null`, arrays and plain objects (no `Date`,
  `Map`, class instances, `NaN` or `undefined` in an array);
- numbers DynamoDB stores as written: finite, no larger than `Number.MAX_SAFE_INTEGER`, and 0 or
  at least `MIN_FIELDS_NUMBER` (1e-130) in size;
- at most `MAX_FIELDS_BYTES` (32 KiB) as UTF-8 JSON, since a DynamoDB item, body included, is
  capped at 400 KB;
- nested at most `MAX_FIELDS_DEPTH` (31) levels, since DynamoDB stores 32 levels of maps and
  lists and `fields` is one of them;
- no empty keys, which DynamoDB refuses, and no `constructor` or `__proto__` keys, which the AWS
  SDK's converter misreads.

A key set to `undefined`, as an optional key in a site's own type can be, is left out when stored.

`Article<F>` and `Page<F>` type `fields` as `F`, the site's own type. `F` must be JSON-shaped, so
`Article<{ at: Date }>` doesn't compile. An `Article<F>` is still an `Article`, so it passes to
content-seo, content-tiptap and anything else that takes one.

```ts
import type { Article } from '@bates-solutions/content-core';

type Recipe = { servings: number; steps: string[] };
const servings = (article: Article<Recipe>) => article.fields?.servings;
```

## Categories

Categories nest through `parentId`, at most `MAX_CATEGORY_DEPTH` (8) levels deep.
`categoryAncestors` gives the ids above a category for breadcrumbs, and `checkCategoryParent`
checks a move before it's written: it refuses a category as its own parent (`self`), under one of
its own descendants (`cycle`), under a parent that doesn't exist (`missing_parent`), or deeper than
the limit (`too_deep`).

```ts
import { categoryAncestors } from '@bates-solutions/content-core';

const byId = new Map(categories.map((c) => [c.id, c]));
const trail = categoryAncestors((id) => byId.get(id), category.id); // parent first
```

An article credits at most 5 authors and sits in at most 10 categories with at most 15 tags
(`MAX_ARTICLE_TERMS`, 30, in all), each id once. The storage package writes one index entry per
term in the article's own transaction, and the cap keeps that within DynamoDB's limits.

## Redirects

A redirect sends an old path to a new path, or to an absolute URL. `normalizePath` puts a path in
the one form redirects are stored and looked up in: one leading slash, no trailing slash, no `.`,
`..` or empty segments, consistent percent-encoding, and query parameters sorted, with the
fragment dropped. Case is kept. It returns undefined for anything that isn't a path on the site.

```ts
import { normalizePath } from '@bates-solutions/content-core';

normalizePath('/Old//Post/?b=2&a=1#top'); // '/Old/Post?a=1&b=2'
normalizePath('https://example.com/x'); // undefined
```

The query is part of the path, so `/old?p=1` and `/old` are different redirects (store `/?p=123` for
a WordPress `?p=` link). To let tracking parameters through, look up the path with its query first
and, when that finds nothing, the path without it. A path target has no `#fragment`; to land on a
section, use an absolute URL.

`planRedirect` collapses chains through permanent (301 or 308) redirects, so most lookups take one
hop. Given the new redirect, a `lookup` for stored redirects by path and the stored redirects that
point at its path, it resolves to the redirect to store and the redirects to rewrite:

- With B→C stored as permanent, adding A→B stores A→C.
- With X→A stored, adding a permanent A→B rewrites it to X→B.
- A temporary (302 or 307) redirect is never collapsed through, which would make it permanent:
  with B→C temporary, adding A→B stores A→B, and a temporary A→B leaves X→A as it is. A request
  then takes one hop more.
- A redirect to its own path (`self`), one that leads back to itself (`loop`), or one that sends a
  request from its own path through more than `MAX_REDIRECT_HOPS` redirects (`too_long`) is
  refused. Only the new redirect and the redirects it rewrites are counted: a redirect further up
  the chain isn't, so a redirect added at the end of a chain can take the chains that lead into it
  past the limit.
- Collapsing is final: once A→B and B→C are stored as A→C, making B→C temporary later leaves A→C
  permanent. Change A's redirect too if it should follow B.

An absolute URL target is never looked up, so a loop through the site's own URL would go
unnoticed. Convert a pasted full URL with `sitePath` first, listing every origin the site answers
on:

```ts
import { sitePath } from '@bates-solutions/content-core';

sitePath('https://example.com/New/#top', 'https://example.com'); // '/New'
sitePath('https://www.example.com/x', ['https://example.com', 'https://www.example.com']); // '/x'
sitePath('https://other.example/x', 'https://example.com'); // undefined: keep the URL
```

Slug changes need no stored redirect: the storage package keeps a retired slug pointing at its
item, and the host redirects to the item's current URL.

## Imported workflow fields

`transition` is the only way an item's `status`, `scheduledFor` and `publishedAt` change in
everyday use. An import writes them directly, so `checkWorkflowState(state, now?)` checks they are
a state the workflow could have reached, and returns an issue for each way they aren't:

- a `published` item needs `publishedAt`;
- a `scheduled` item needs `scheduledFor`, and a `publishedAt` from an earlier publish can't be
  after it;
- no other status has a `scheduledFor`;
- with `now`, no `publishedAt` is after it: an item still to come is `scheduled`.

A `draft`, `in_review` or `archived` item may keep a `publishedAt`, as it does after an unpublish
or an archive. content-dynamodb's `importItem` runs this check.

## Timestamps

Stored times are ISO 8601 strings in UTC, so they sort as strings. `toUtcTimestamp` converts a time
with a `Z` or `±hh:mm` offset to that form and returns undefined for anything else, including a time
with no offset (what a `datetime-local` input gives), which would otherwise be read in the server's
own timezone, and a date or time that doesn't exist (`2026-02-30`, `24:00`). `requireUtcTimestamp` does the same for a value that must be valid, and throws a
`RangeError` naming the field.

```ts
import { requireUtcTimestamp, toUtcTimestamp } from '@bates-solutions/content-core';

toUtcTimestamp('2026-12-10T00:00:00-08:00'); // '2026-12-10T08:00:00.000Z'
toUtcTimestamp('2026-12-10T08:00'); // undefined: no offset
requireUtcTimestamp(input.publishedAt, 'publishedAt'); // throws a RangeError for a bad value
```

## Upgrading to 0.2

0.2 adds the taxonomy and redirect rules above, and tightens `articleSchema`: an article over the
per-list caps, or with an id repeated in one list, no longer parses. Articles stored under 0.1
that break either rule must be trimmed before they're saved again; the storage package re-validates
an article on every update.

See the [repository README](https://github.com/Bates-Solutions/content#readme) for the other packages.

Made by [Bates Solutions](https://bates-solutions.com/?utm_source=jsr&utm_medium=readme&utm_campaign=content-core).
