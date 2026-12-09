# @bates-solutions/content-indexnow

Tells search engines about changed pages through [IndexNow](https://www.indexnow.org/), so new
and edited content is recrawled in minutes instead of days.

- `submitUrls`: batched (10,000 URLs a request), retried (network errors, 429, 5xx, with
  backoff and Retry-After) and never throws, so it is safe in a publish path.
- `content-indexnow` CLI for CI: diffs the new sitemap against the deployed one and submits the
  added, changed and removed URLs.
- `createIndexNowHook`: handlers for publish, unpublish and URL-change events.

```bash
npx jsr add @bates-solutions/content-indexnow
```

The key is configuration, never code. Each site serves it at `https://<host>/<key>.txt`; `keyFile`
returns that path and body.

## In a publish path

```ts
import { createIndexNowHook } from '@bates-solutions/content-indexnow';

const indexNow = createIndexNowHook<Article>(
  {
    key: process.env.INDEXNOW_KEY ?? '',
    host: 'www.example.com',
    enabled: process.env.STAGE === 'prod',
  },
  {
    urlFor: (article) => `https://www.example.com/blog/${article.slug}`,
    relatedUrls: () => ['https://www.example.com/blog', 'https://www.example.com/blog/feed.xml'],
  }
);

await indexNow.published(article); // resolves with a SubmitResult, never rejects
```

## In CI, after a deploy

JSR packages can't install a command, so add a two-line script to the site:

```js
// scripts/indexnow.mjs
import { run } from '@bates-solutions/content-indexnow/cli';
process.exitCode = await run(process.argv.slice(2));
```

Run it before the upload replaces the deployed sitemap, passing that sitemap's URL as
`--previous`:

```bash
node scripts/indexnow.mjs --host www.example.com \
  --sitemap dist/sitemap.xml --previous https://www.example.com/sitemap.xml
```

On dev and staging, pass `--noop` (or set `INDEXNOW_NOOP=1`) to print the list without sending it.
Exit codes:

- `0`: done, including when a submission failed, so a search engine outage never fails a deploy.
- `1`: a submission failed and `--strict` was given, or the input couldn't be read with `--strict`.
- `2`: a usage error, such as a missing `--host` or both `--sitemap` and `--urls`.

Run it with `--help` for every option.
