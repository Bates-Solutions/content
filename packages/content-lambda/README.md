# @bates-solutions/content-lambda

Lambda handler factories for the Bates Solutions content libraries. They run the work a content
site needs on a schedule or behind an API, over a
[`@bates-solutions/content-dynamodb`](https://jsr.io/@bates-solutions/content-dynamodb) store. The
host keeps its own infrastructure, auth and table: a factory takes a store and returns a handler.

This release has the scheduled-publish runner, the admin API for every collection in the store and
the redirect lookup.

```bash
npx jsr add @bates-solutions/content-lambda @bates-solutions/content-dynamodb
npm install @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
```

## Scheduled publishing

`createPublishRunner` returns a handler that publishes every scheduled article and page whose time
has come. Run it on a schedule, such as an EventBridge Scheduler rule every minute.

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createContentStore } from '@bates-solutions/content-dynamodb';
import { createPublishRunner } from '@bates-solutions/content-lambda';

// Outside the handler, so warm invocations reuse the client.
const store = createContentStore({
  client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  tableName: process.env.TABLE_NAME ?? '',
  prefix: 'blog',
});

export const handler = createPublishRunner({ store, log: console.warn });
```

A run:

- calls the store's `publishDue` for articles, then pages, with one timestamp for the whole run;
- calls again while a call returns a full page (`limit` items published or failed, default 100)
  and published at least one of them, up to `maxRounds` calls per kind (default 10);
- reads each published item back and fires the `published` event for it, ten at a time;
- returns `{ now, published: { articles, pages }, failed }`.

A scheduled item that a racing edit changed is skipped and comes round on a later run. A write that
throws lands in `failed` (once per item, with its last error), is logged, and stays due. The run
throws a `PublishRunError` when every write it tried failed and nothing was published, so Lambda's
retries and error alarms see an outage, not one bad item. It also throws one when a store call
itself throws: the other kind still drains, and everything published is announced before the
throw. The error's `result` says what the run did. Index reads are eventually consistent, so an
item can take a run or two to show up.

A run stops starting store calls once fewer than `reserveMs` (default 10 seconds) of the
invocation are left, so it has time to announce what it published; the rest waits for the next run.
Give the function a timeout well above that, such as 60 seconds. Overlapping runs are safe, since
each publish is a conditional write, but a reserved concurrency of 1 keeps them from racing.

Schedule it with EventBridge Scheduler, for example in Terraform:

```hcl
resource "aws_scheduler_schedule" "publish" {
  name                = "content-publish"
  schedule_expression = "rate(1 minute)"
  flexible_time_window { mode = "OFF" }
  target {
    arn      = aws_lambda_function.publish.arn
    role_arn = aws_iam_role.scheduler.arn # allowed lambda:InvokeFunction on the function
    retry_policy { maximum_retry_attempts = 0 } # the next run picks up anything missed
  }
}
```

| Option      | Default      | What it does                                           |
| ----------- | ------------ | ------------------------------------------------------ |
| `store`     | required     | The site's store; only `articles` and `pages` are used |
| `events`    | none         | Publish event handlers, see below                      |
| `clock`     | system clock | Returns the current time as an ISO timestamp           |
| `limit`     | `100`        | Items per store call, 1 to 100                         |
| `maxRounds` | `10`         | Store calls per kind in one run, 1 to 1000             |
| `reserveMs` | `10000`      | Invocation time kept for announcing, see above         |
| `log`       | none         | Takes a line for each failure the run recovers from    |

The function needs `dynamodb:Query` on the table's `gsi1` index (or your `keyNames.gsi1`) and
`dynamodb:PutItem` on the table. Publishing an article that references terms rewrites its term
memberships in a transaction, which DynamoDB authorises as `PutItem` per item; publishing never
changes which terms an article has, so it needs no `UpdateItem` or `DeleteItem`. Add
`dynamodb:GetItem` when you pass a `published` handler: the runner reads each item back for it.

The repo's [`terraform/content-table`](../../terraform/content-table) module outputs this as
`publish_runner_policy_json`, and its [example](../../terraform/examples/site) wires the schedule,
the admin API and the redirect lookup.

## Admin API

`createAdminApi` is the API an admin screen calls: articles and pages through content-core's schemas
and workflow, and categories, tags, authors and redirects. Mount it behind an API Gateway HTTP API or a Lambda function URL (payload
format 2.0).

```ts
import { createAdminApi } from '@bates-solutions/content-lambda';
import type { EditorialRole } from '@bates-solutions/content-core';

const roles: readonly EditorialRole[] = ['contributor', 'author', 'editor'];

const api = createAdminApi({
  store,
  // The host authenticates: here a JWT authorizer verified a Cognito token, and the role is a
  // custom claim. Return undefined for 401.
  actor: ({ authorizer }) => {
    const claims = authorizer?.jwt?.claims;
    const role = claims?.['custom:role'];
    return typeof claims?.['sub'] === 'string' && roles.includes(role as EditorialRole)
      ? { authorId: claims['sub'], role: role as EditorialRole }
      : undefined;
  },
  events,
  urlFor: ({ kind, item }) =>
    `https://example.com/${kind === 'article' ? 'blog/' : ''}${item.slug}`,
  basePath: '/admin',
  log: console.warn,
});

export const handler = api.handler;
```

`api.handle(request)` takes and returns plain objects (`AdminRequest`, `AdminResponse`), for tests
or another server. CORS is left to API Gateway.

| Method and path                              | Does                                             | Success                  |
| -------------------------------------------- | ------------------------------------------------ | ------------------------ |
| `GET /{kind}?status=&author=&limit=&cursor=` | Items in some statuses, newest first (see below) | 200 `{ items, cursor? }` |
| `GET /{kind}/{id}`                           | One item                                         | 200 `{ item, rev }`      |
| `POST /{kind}`                               | Creates a draft                                  | 201 `{ item, rev }`      |
| `PATCH /{kind}/{id}`                         | Changes content fields                           | 200 `{ item, rev }`      |
| `POST /{kind}/{id}/actions`                  | A workflow action, `{ rev, action }`             | 200 `{ item, rev }`      |
| `GET /{kind}/{id}/history?limit=&cursor=`    | Kept versions, newest first, without bodies      | 200 `{ items, cursor? }` |
| `GET /{kind}/{id}/history/{rev}`             | One kept version                                 | 200 `{ item, rev }`      |
| `POST /{kind}/{id}/history/{rev}/restore`    | Writes that version back, `{ rev }`              | 200 `{ item, rev }`      |
| `GET /{kind}/{id}/working`                   | The working copy                                 | 200 working copy         |
| `PUT /{kind}/{id}/working`                   | Saves it, `{ rev, ...fields }`                   | 200 working copy         |
| `DELETE /{kind}/{id}/working?saveId=`        | Drops it, or only that save                      | 204                      |
| `POST /{kind}/{id}/working/apply`            | Applies it to the item, `{ rev, saveId }`        | 200 `{ item, rev }`      |
| `DELETE /{kind}/{id}?rev=`                   | Removes an item that isn't live                  | 204                      |

### Articles and pages

`{kind}` is `articles` or `pages`; `action` is `{ type }` for `submit`, `return`, `unschedule`,
`publish`, `unpublish`, `archive` and `restore`, and `{ type: 'schedule', at }`.

- **Lists.** `status` is one status or a comma list, merged newest first (a lone `scheduled` is
  soonest first). `author` lists the articles of that author, in every status unless `status`
  narrows them, always newest first, `scheduled` included; pages have no authors (400). Either `status` or `author` is required, and an
  unknown status is 400.
- **Revisions.** Every write sends the `rev` it read, in the body (the query for `DELETE`) or as
  `If-Match`. A stale one is 409 and never overwrites; a missing one is 428.
- **Fields.** `POST` takes the item's content fields, and an `id` (a UUID when left out).
  `ownerId` is the actor, and only an editor may name another owner. `PATCH` takes the fields to
  change; `null` clears an optional one. `status`, `scheduledFor`, `publishedAt` and the audit
  times change only through actions, and `id` and `ownerId` never: sending them is 422, as is an
  unknown field.
- **Site fields.** `fields` is checked by the store's schema for the kind: a value it refuses is
  422 `invalid` with issue paths under `fields`, and so is any `fields` when the store has no
  schema. `PATCH` replaces `fields` whole; `null` removes them.
- **Who may do what.** Actions follow content-core's workflow. Editors change any item; authors
  their own; contributors their own while it is a draft or in review. An item that is published or
  scheduled must be unpublished or unscheduled before it is removed (409 `live`); then editors
  remove any item, and authors and contributors only their own drafts.
- **History.** Each `PATCH` keeps the version it replaces (see content-dynamodb's "Item
  history"). Anyone signed in may list and read versions, as with items. A restore is a content
  change: the body's `rev` (or `If-Match`, with no body needed) is the item's current revision, only those who may edit
  the item may do it, and it is refused as a `PATCH` would be. A version not kept is 404, and a
  path `{rev}` that isn't a whole number from 1 is 400.
- **Working copy.** One per item, for autosave (see content-dynamodb's "Working copy"). `GET`
  gives `{ changes, baseRev, savedAt, savedBy, saveId }`, or 404 when there is none; anyone signed in may
  read it. `PUT` takes the fields to change as `PATCH` does (checked the same way for unknown or
  workflow fields, 422) and the `rev` they were made from, and keeps the save even when that rev is
  stale; `savedBy` is the actor's author id. A 409 on `PUT` means other writes to the item kept
  it busy; send it again. `DELETE` with `?saveId=` drops only that save, and is 409 when a newer
  one has replaced it (400 when empty); a 409 without it means writes kept the item busy. Saving, dropping and applying need the right to edit
  the item. Applying is a content change like `PATCH`: the body's `rev` (or `If-Match`, with no
  body needed) is the item's current revision, a copy made from another one is 409, and it is refused as a `PATCH` would be. A `saveId` (in the body, or `?saveId=` beside `If-Match`) applies only that save: 409 when a newer one replaced it, 400 when it isn't a non-empty string. Send the `saveId` of the copy the editor saw, so another editor's later autosave is never applied unseen. A refused apply keeps the copy. Applying when there is no copy, as
  when another editor applied or dropped it first, is 404 like a missing item; `GET` the item to
  tell them apart.
- **Events.** `publish` fires `published`; `unpublish`, or `archive` from published, fires
  `unpublished`. A change to a published item (an update, a restore or an applied working copy) fires `published`, or `urlChanged` with the old URL
  when its slug (or a page's parent) changed and both `urlFor` and a `urlChanged` handler are given.

### Terms and redirects

| Method and path                 | Does                                      | Success                               |
| ------------------------------- | ----------------------------------------- | ------------------------------------- |
| `GET /{terms}?limit=&cursor=`   | Every term of the kind, by name           | 200 `{ items, cursor? }`              |
| `GET /{terms}/{id}`             | One term                                  | 200 `{ item, rev }`                   |
| `POST /{terms}`                 | Creates a term                            | 201 `{ item, rev }`                   |
| `PATCH /{terms}/{id}`           | Changes fields, with `rev`                | 200 `{ item, rev }`                   |
| `DELETE /{terms}/{id}?rev=`     | Removes a term                            | 204                                   |
| `GET /categories/{id}/children` | A category's children, by name            | 200 `{ items, cursor? }`              |
| `GET /categories?top=true`      | The top-level categories, by name         | 200 `{ items, cursor? }`              |
| `GET /redirects?limit=&cursor=` | Every redirect, by the path it comes from | 200 `{ items, cursor? }`              |
| `GET /redirects?from=`          | The redirect from a path                  | 200 `{ item, rev }`                   |
| `PUT /redirects`                | Adds a redirect, or with `rev` changes it | 201 or 200 `{ item, rev, remaining }` |
| `DELETE /redirects?from=&rev=`  | Removes a redirect                        | 204                                   |

`{terms}` is `categories`, `tags` or `authors`. `PUT /redirects` takes `{ from, to, status, rev }`;
`status` is 301 (the default), 302, 307 or 308.

- **Who may do what.** Anyone signed in reads; only editors write (403 otherwise).
- **Fields.** As for items: `POST` takes the term's fields and an optional `id`, `PATCH` the fields
  to change, `null` clears an optional one (a category's `parentId: null` moves it to the top),
  and `id` never changes.
- **Revisions.** Term writes send the `rev` they read, as items do. A redirect `PUT` without a
  `rev` only adds: a path that already has a redirect is 409 `exists`, so a stale screen never
  overwrites one. With the `rev` read, it changes the redirect; a stale one is 409 `conflict`.
- **Refusals.** A category whose parent is missing (`parent_missing`), that would sit under itself
  (`parent_cycle`) or too deep (`too_deep`) is 422; one with children (`has_children`) and a term
  an article uses (`in_use`) can't be removed (409). A redirect to its own path (`self`), back to
  where it started (`loop`), through too many hops (`too_long`) or needing too big a transaction
  (`too_many`) is 422.
- **Chains.** The store collapses redirect chains. `remaining: true` means more redirects point
  at the path than one transaction could rewrite: put it again, with the new `rev`, until it is
  false.
- **No events.** Term and redirect writes fire no publish events. A term whose slug changes keeps
  its old slug as a retired claim, not a `/redirects` entry: the store's `resolveSlug` finds the
  term by it with `moved: true`, so the host can redirect the archive's old URL.

Errors are JSON, `{ error }` plus `issues`, `missing` or `message` where they apply:

| Status | `error`                                                                                                                                            |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `bad_request`: bad JSON, query, path or `rev`                                                                                                      |
| 401    | `unauthorized`: `actor` returned nothing                                                                                                           |
| 403    | `forbidden`                                                                                                                                        |
| 404    | `not_found`                                                                                                                                        |
| 405    | `method_not_allowed`, with `Allow`                                                                                                                 |
| 409    | `conflict`, `exists`, `slug_taken`, `live`, `in_use`, `has_children`                                                                               |
| 413    | `payload_too_large`: over `maxBodyBytes` (default 1 MiB)                                                                                           |
| 422    | `invalid` (with `issues`), `term_missing` (with `missing`), `invalid_transition`, `invalid_schedule`, and the category and redirect refusals above |
| 428    | `rev_required`                                                                                                                                     |
| 500    | `internal`: logged, never detailed                                                                                                                 |

The function needs `dynamodb:Query` on the table and its `gsi1` index, and `dynamodb:GetItem`,
`BatchGetItem`, `PutItem`, `UpdateItem`, `DeleteItem` and `ConditionCheckItem` on the table: writes
are transactions, and DynamoDB checks each item's own action.

## Redirect lookup

`createRedirectHandler` answers old URLs: redirects stored in the store, and articles and pages
that have moved away from a slug. Given the host's URL scheme as `routes`, an old slug redirects
301 to the item's current URL. Without `routes`, only stored redirects are answered.

```ts
import { createRedirectHandler, type ContentRoutes } from '@bates-solutions/content-lambda';

// Articles under /blog/<slug>, pages at their slugs from the top.
const routes: ContentRoutes = {
  match(path) {
    const segments = path.split('/').slice(1);
    if (segments[0] === 'blog') {
      return segments.length === 2 ? { kind: 'article', slug: segments[1] ?? '' } : undefined;
    }
    return segments[0] === '' ? undefined : { kind: 'page', slugs: segments };
  },
  article: (article) => `/blog/${article.slug}`,
  page: (_page, slugs) => `/${slugs.join('/')}`,
};

// Give site paths rather than absolute URLs: a path that comes back as the one asked about,
// in any spelling, is never redirected to itself.
const redirects = createRedirectHandler({ store, routes });
export const handler = redirects.handler;
```

A path is answered in this order:

1. A stored redirect from the path with its query (`/?p=12` for an old WordPress link).
2. A stored redirect from the path without its query. The query is added to the target, so links
   with tracking parameters still redirect and keep them.
3. An article or page the path names by a slug it has moved away from, as 301 to its current URL,
   with the query. A nested page's path moves when its own slug, an ancestor's slug or its parent
   changes. Only published items, under published ancestors, are redirected to, so an old slug
   never reveals a draft. A published link article (content-core's `externalUrl`) has no page, so
   its slug, current or old, is 302 to the outside URL, without the query.
4. Otherwise 404, or the host's `notFound` response.

Paths are normalized first, as content-core's `normalizePath` does: a trailing slash, `.` and
`..` segments, a fragment and the spelling of percent-encoding don't matter; case does. A path
that isn't on the site is 404 without a read. A query that can't be normalized, such as one with
a stray `%`, is left out and the path is looked up without it.

### Where it runs

Lambda@Edge can't read a regional DynamoDB table quickly, so the lookup runs at the origin, in one
of two shapes:

- **A CloudFront origin.** Deploy `handler` behind a Lambda function URL and route the paths the
  site doesn't serve to it, such as with an origin group that fails over to it on 404 or 403. It
  looks up the request's own path and query. CloudFront caches its answers for the times below.
  - **Cache policy:** a custom one that keys on all query strings and on no headers or cookies,
    with a minimum TTL of 0 so the handler's `Cache-Control` sets the time. A policy that drops
    the query (such as `CachingOptimized`) never matches a redirect like `/?p=12`; one that
    forwards the query without keying on it serves one visitor's query in everyone's `Location`;
    one that keys on cookies gives each visitor their own cache entry. Avoid the managed
    `UseOriginCacheControlHeaders-QueryStrings`: it forwards the `Host` header, which a function
    URL refuses.
  - **Origin request policy:** none is needed. If the behaviour has one, use
    `AllViewerExceptHostHeader`, for the same reason.
  - **Access:** set the function URL's auth type to `AWS_IAM` and reach it through CloudFront
    Origin Access Control, so it can't be called directly, skipping the cache and reading the
    table on every request.
- **A call from a server-side renderer.** Call `redirects.lookup(path)` before rendering a 404, and
  answer `{ status, location }` when it gives one. `lookupRedirect(store, path, { routes })` does
  the same without a handler.

To call the handler over HTTP from another server instead, set `pathParam` (such as `'path'`) and
send `GET /?path=<path>`. Without it the query parameter is ignored, so a visitor can't ask the
origin about another path.

### Caching

| Answer        | `Cache-Control`                                   |
| ------------- | ------------------------------------------------- |
| 301, 308      | `public, max-age=<cacheSeconds>`, default 300     |
| 302, 307, 404 | `public, max-age=<shortCacheSeconds>`, default 60 |
| 400, 405, 500 | `no-store`                                        |

A host `notFound` response keeps its own `cache-control` when it sets one. Set the times to how
long a stale answer may last: a new redirect or slug change shows once cached answers expire, or
when the host invalidates the path in CloudFront.

Lookups read eventually consistent by default, at half the read cost of a strongly consistent
read; a write may take a second or so to show, well inside the cache time. Pass
`consistent: true` to read strongly consistent.

Only GET and HEAD are answered; anything else is 405. The function needs `dynamodb:GetItem` on the
table.

## Publish events

The handlers take `PublishEvents`, an object with optional `published`, `unpublished` and
`urlChanged` handlers. Each receives a `ContentItem`, `{ kind: 'article', item }` or
`{ kind: 'page', item }`, so one handler can build the URL for both. The runner fires `published`;
the admin API fires all three. With `fields` schemas on the store, `createAdminApi` and
`createPublishRunner` infer them, and handlers get `ContentItem<A, P>`: `item.fields` has the
site's types.

A handler that throws or rejects is logged and never fails the write that raised it. The shape
matches content-indexnow's hook, so it passes straight in:

```ts
import { createIndexNowHook } from '@bates-solutions/content-indexnow';
import type { ContentItem } from '@bates-solutions/content-lambda';

const events = createIndexNowHook<ContentItem>(
  { host: 'example.com', key: process.env.INDEXNOW_KEY ?? '' },
  {
    urlFor: ({ kind, item }) =>
      `https://example.com/${kind === 'article' ? 'blog/' : ''}${item.slug}`,
  }
);

export const handler = createPublishRunner({ store, events });
```

Events fire for link articles too (`externalUrl`, see content-core), since the list and archive
pages they show on change. A link article has no page, so keep it away from IndexNow: wrap the hook's
handlers so they return early when content-core's `hasPage(content.item)` is false (pass the item,
not the `{ kind, item }` wrapper).

Use your own handlers for other work, such as purging a CDN path or triggering a static rebuild.

## Runtime

The handlers use web APIs only, with no Node built-ins, so they also run outside Lambda. They take
the time from `clock`, never from the environment.

## License

MIT
