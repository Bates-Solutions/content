# @bates-solutions/content-indexnow

Tells search engines about changed pages through [IndexNow](https://www.indexnow.org/), so new
and edited content is recrawled in minutes instead of days.

- `submitUrls`: batched (10,000 URLs a request), retried (network errors, 429, 5xx, with
  backoff and Retry-After) and never throws, so it is safe in a publish path.
- `content-indexnow` CLI for CI: diffs the new sitemap against the deployed one and submits the
  added, changed and removed URLs.
- `createIndexNowHook`: handlers for publish, unpublish and URL-change events.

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

Fetch the deployed sitemap before the deploy replaces it, or pass its URL as `--previous` and run
the CLI before the upload:

```bash
npx content-indexnow --host www.example.com \
  --sitemap dist/sitemap.xml --previous https://www.example.com/sitemap.xml
```

On dev and staging, pass `--noop` (or set `INDEXNOW_NOOP=1`) to print the list without sending it.
The CLI exits 0 even when a submission fails, so a search engine outage never fails a deploy;
`--strict` exits 1 instead. Run `content-indexnow --help` for every option.
