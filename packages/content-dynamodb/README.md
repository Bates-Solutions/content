# @bates-solutions/content-dynamodb

DynamoDB storage for the Bates Solutions content libraries. It stores articles, pages, categories,
tags, authors and path redirects from
[`@bates-solutions/content-core`](https://jsr.io/@bates-solutions/content-core) in the host's own
table. The library creates no tables: the host's infrastructure owns the table, and one key prefix
is one site.

```bash
npx jsr add @bates-solutions/content-dynamodb
npm install @aws-sdk/client-dynamodb @aws-sdk/lib-dynamodb
```

```ts
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createContentStore } from '@bates-solutions/content-dynamodb';

const { articles, categories } = createContentStore({
  client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  tableName: process.env.TABLE_NAME ?? '',
  prefix: 'blog', // a tenant's site might use `t-42.blog`
});

const created = await articles.create(newArticle, new Date().toISOString());
if (!created.ok) throw new Error(created.error); // 'slug_taken', 'invalid', ...

const { item, rev } = created.value;
await articles.act(item.id, rev, { type: 'publish' }, actor, new Date().toISOString());

await categories.create({ id: 'c1', slug: 'recipes', name: 'Recipes' });
const top = await categories.children(undefined); // top-level categories, by name
```

## Serving redirects

A host answers a request in this order: a path redirect, then a slug redirect, then the page.

```ts
import { normalizePath } from '@bates-solutions/content-core';

const { redirects, articles } = createContentStore({
  client,
  tableName,
  prefix: 'blog',
  siteOrigins: ['https://example.com', 'https://www.example.com'],
});

async function route(pathAndQuery: string, slug: string) {
  // The path with its query first, then without it, so a link with tracking parameters still
  // finds its redirect. The parameters aren't carried to the target.
  const path = normalizePath(pathAndQuery);
  const found =
    (path && (await redirects.get(path))) ??
    (path?.includes('?') ? await redirects.get(path.slice(0, path.indexOf('?'))) : undefined);
  if (found) return { status: found.item.status, location: found.item.to };

  const article = await articles.resolveSlug(slug);
  if (article?.moved) return { status: 301, location: `/blog/${article.item.slug}` };
  return article ? { status: 200, article: article.item } : { status: 404 };
}
```

`found.item.status` is 301 or 308 for a permanent move, 302 or 307 for a temporary one
(`isTemporaryRedirect`). Each redirect is one response, and the browser follows the next one
itself.

## The table

The store needs a string partition key and sort key, and one global secondary index with a string
partition and sort key that **projects ALL attributes**. The default names are `pk`, `sk`, and
index `gsi1` on `gsi1pk` and `gsi1sk`. A table with other names passes `keyNames`, for example
`{ pk: 'PK', sk: 'SK', gsi1: 'GSI1', gsi1pk: 'GSI1PK', gsi1sk: 'GSI1SK' }`. The four attribute
names must differ, and none may be an item field (such as `id`, or a redirect's `from`, `to` and
`status`) or `kind`, `rev`, `version`, `articleId`, `refVersion`, `retired` or `incarnation`.

The document client must keep default unmarshalling: `wrapNumbers` is refused, since revisions and
numeric fields have to come back as numbers.

Items it writes, for prefix `<p>`:

| Item                    | Partition key                                            | Sort key      | Index partition                         | Index sort key |
| ----------------------- | -------------------------------------------------------- | ------------- | --------------------------------------- | -------------- |
| Article or page         | `<p>#article#<id>` / `<p>#page#<id>`                     | `item`        | `<p>#<kind>#status#<status>`            | `<time>#<id>`  |
| Article slug claim      | `<p>#slug#article#<slug>`                                | `slug`        |                                         |                |
| Page slug claim         | `<p>#slug#page#<parentId>#<slug>`                        | `slug`        |                                         |                |
| Category, tag or author | `<p>#category#<id>` / `<p>#tag#<id>` / `<p>#author#<id>` | `item`        | `<p>#<kind>#all`                        | `<name>#<id>`  |
| Term slug claim         | `<p>#slug#<kind>#<slug>`                                 | `slug`        |                                         |                |
| Category child entry    | `<p>#category#children#<parentId>`                       | `<name>#<id>` |                                         |                |
| Category tree version   | `<p>#category#tree`                                      | `tree`        |                                         |                |
| Term membership         | `<p>#terms#<kind>#<termId>`                              | `<articleId>` | `<p>#article#<kind>#<termId>#published` | `<time>#<id>`  |
| Path redirect           | `<p>#redirect#<from>`                                    | `redirect`    | `<p>#redirect#to#<to>`                  | `<from>`       |
| Redirect list entry     | `<p>#redirect#all`                                       | `<from>`      |                                         |                |

Ids and slugs in keys are URI-encoded. A prefix may hold only letters, digits and `_ . : -`, so one
site's keys can never fall inside another's. The index sort time is `publishedAt` for published
and archived items, `scheduledFor` for scheduled ones and `updatedAt` otherwise, in UTC. `<name>`
is the term's name in lower case, joined to the id by U+0000 (written `#` in the table), so a name
sorts before longer names that start with it. A top-level category's child entry has an empty
`<parentId>`.
Redirect paths are stored normalized (content-core's `normalizePath`), which leaves only printable
ASCII and no `#`, so they go into keys as they are. A path longer than 900 characters is cut to
its first 835, then U+0000 and its SHA-256, to stay inside DynamoDB's key size limits; it lists
by those first characters. Only a redirect whose target is a path has index keys: an absolute URL
is never looked up. The index can hold only one entry per item, so the list of redirects is a
second item per redirect.
Items also carry `kind` and `rev` attributes; the tree version item carries `version`. Articles,
pages, terms and redirects carry `incarnation`, a random token set at create. A slug claim carries its
item's `id` and `incarnation`, and `retired: true` once the item has moved to another slug. A term
membership is one article's reference to one term. Only a published article's memberships carry
index keys, so a term's archive partition holds its published articles and nothing else. A term an
article has referenced carries `refVersion`, which each new reference moves on.

## Behaviour

- **Revisions.** Every read returns `{ item, rev }`. `update`, `act` and `remove` take the `rev`
  that was read and return `conflict` when the item has changed since, so two editors cannot
  overwrite each other.
- **Slugs.** A slug claim item is written in the same transaction as the item, so a slug cannot be
  taken twice. Article slugs are unique in the site; page slugs among their siblings. Changing
  the slug (or a page's parent) claims the new one and keeps the old claim, retired.
- **Slug-change redirects.** Articles, pages and terms each have `resolveSlug(slug)` (pages:
  `resolveSlug(slug, parentId)`). It returns `{ item, rev, moved }`: `moved: false` for the
  item's current slug, `moved: true` for one it moved away from, so the host redirects to the
  item's current URL. Every old slug points at the item, not at the next slug, so redirects
  never chain. `getBySlug` finds current slugs only.
  - An old slug of an article or page that isn't published resolves to nothing, so a redirect
    never reveals a draft. Its current slug resolves as `getBySlug` does.
  - An item can take back one of its old slugs, which makes it current again. Another item can
    take over a retired slug, on create or update, which drops the redirect. A slug another item
    holds as its current one is still `slug_taken`; of a takeover and a take-back racing for one
    slug, one wins and the other gets `slug_taken`.
  - `remove` deletes the item and its current claim only. Its retired claims stay behind,
    resolve to nothing, and can be taken over. An item created later with the same id has a new
    `incarnation`, so they don't lead to it either.
  - A current slug resolves whenever it is the item's current one. A version before 0.4 drops the
    `incarnation` when it rewrites an item; the item's current slug still resolves, but the old
    slugs it had under 0.4 resolve to nothing.
- **Path redirects.** `redirects` has `put`, `get`, `remove` and `list`.
  `put({ from, to, status }, now)` adds a redirect or changes the one from that path; `status` is
  301 (the default), 302, 307 or 308. `from` and a path `to` are normalized first, so `/Old/` and
  `/Old#top` are one redirect. With `siteOrigins`, a `to` that is a URL on one of the site's
  origins is stored as its path, so a loop through it is caught; a path holds no `#fragment`, so
  the fragment is dropped. Any other URL is stored as it is. `get(path)` normalizes the path and reads strongly consistent. `remove(from, rev)` is
  conditioned on the revision, like the other repositories, and leaves redirects to the path as
  they are. As for items, a path removed and given a redirect again starts at revision 1, so a
  `rev` read before the removal still matches: re-read before removing. `list()` pages through every redirect by the path it comes from.
  - Chains collapse as content-core's `planRedirect` describes: with B→C stored, adding A→B
    stores A→C, and with A→B stored, adding a permanent B→C rewrites A→B to A→C. A temporary
    redirect is never collapsed through. `put` returns `self` for a redirect to its own path,
    `loop` for one that leads back to it, and `too_long` for one that takes a request through
    more than `MAX_REDIRECT_HOPS` (5) redirects.
  - The redirect, every redirect it rewrites, and a check on every redirect it looked up (or on the
    path being free) are one transaction, each conditioned on the revision and incarnation read, so
    a path removed and given a redirect again in between doesn't pass for the one read. A racing
    change to any of them returns `conflict`. DynamoDB holds 100 items in a transaction. When a path
    has more redirects into it than fit, the rest are left pointing at it, one hop longer, and the
    next put of the path's redirect rewrites more of them; put's result has `remaining: true` until
    none are left. `too_many` comes back only when the redirect and its checks alone don't fit.
  - The redirects into a path are found in the index, which is eventually consistent, then read
    again strongly consistent, and only those still pointing at the path are rewritten. One
    added a moment before may be missed and left uncollapsed: it points at the old path, and a
    request takes one hop more. It never makes a loop.
  - The hop limit holds for the redirect being added and those it rewrites, as they are written.
    A redirect pointing at one of them is not counted, nor one the index missed or that didn't
    fit, nor one into a
    temporary redirect (never rewritten), so a later change at the end of a chain can make a
    longer one. Each hop is one response, and browsers give up after
    about 20.
  - Path redirects and slug redirects don't see each other. A path redirect to an item's old
    slug, where the item's slug redirect leads back to that path, loops in the browser: point
    path redirects at current URLs.
- **Workflow.** Workflow fields change only through `act`, which applies content-core's
  `transition` and its role rules. `update` ignores workflow and audit fields.
- **Scheduled publishing.** `publishDue(now)` publishes scheduled items whose time has come, dated
  at their schedule; call it from a scheduled job. It returns `{ published, failed }`: a write that
  throws doesn't stop the run, and its item stays due for the next one.
- **Lists.** `list(status)` reads the index: newest first (soonest first for `scheduled`), up to
  100 a page, with an opaque cursor. Index reads are eventually consistent.
- **Terms.** `categories`, `tags` and `authors` each have `create`, `get`, `getBySlug`, `update`,
  `remove` and `list`, with the same revisions and results as articles. Slugs are unique per kind
  across the site. `list()` reads the index by name, case ignored. Terms have no workflow.
  `remove` refuses a term any article references, draft or published (`in_use`).
- **Term references.** An article may reference only terms that exist: a create or update naming
  any that don't returns `{ ok: false, error: 'term_missing', missing }`, listing each missing
  `{ kind, id }`. The check is part of the article's write, and a term remove is conditioned on
  the term's `refVersion` as it read it, so a term removed while an article adds it, or an article
  adding a term while it is removed, can't leave a dangling reference: one side returns
  `term_missing` or `conflict`. An article write touches only the memberships that change; one
  that swaps every term of an article at content-core's caps (5 authors, 10 categories, 15 tags)
  is 93 transaction items, inside DynamoDB's limit of 100.
- **Archives.** `articles.listByTerm(kind, termId)` lists a term's published articles, newest
  first by `publishedAt`, with the same limit and cursor as `list`. It reads the index, then the
  articles, and leaves out any the index still lists but that are no longer published or no longer reference
  the term.
- **Category tree.** `create` and `update` refuse a parent that doesn't exist (`parent_missing`),
  that would make a category its own ancestor (`parent_cycle`), or that would put the category or
  anything under it deeper than content-core's `MAX_CATEGORY_DEPTH` (`too_deep`). `remove` refuses
  a category with children (`has_children`). `children(parentId)` lists a category's children by
  name, or the top level with no parent, from a strongly consistent read. Every change to the
  tree's shape (a create under a parent, a move, a rename that moves the child entry, a remove)
  writes the site's tree version, conditioned on the version it read before checking, so two
  overlapping changes can't together make a cycle, a tree too deep or an orphan: one returns
  `conflict`, and the caller retries.
- **Upgrading from 0.2.** 0.2 wrote no term memberships, and 0.3 doesn't backfill them. An
  article stored by 0.2 is missing from its archives, and its terms can be removed while it still
  references them. A content edit writes memberships only for terms it adds. A status change
  (publish, unpublish, archive) writes them all, but without checking that the terms still exist,
  so it can index a term removed in the meantime. Use 0.3 on a table with no 0.2 articles.
- **Upgrading to 0.4.** 0.4 keeps retired slug claims, which earlier versions don't know. A 0.3
  store reading them treats an old slug as current (`getBySlug` returns the item, with
  `incarnation` showing), can return an unrelated item that reuses a removed item's id, and refuses
  to take a retired slug (`slug_taken`). So move every reader of a table to 0.4 before any writer,
  and roll back only to a table with no retired claims: delete the slug claims carrying
  `retired: true` first.
- **Upgrading to 0.5.** 0.5 adds redirect items under `<p>#redirect#` and changes nothing else;
  earlier versions ignore them. A table whose `keyNames` use `from` or `to` must
  rename them first.
- **Errors.** Expected outcomes come back as `{ ok: false, error }`; DynamoDB and network failures
  throw.
- **Item size.** DynamoDB items are capped at 400 KB, body included.

## Development

The integration tests run against [DynamoDB Local](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.html)
when `DYNAMODB_ENDPOINT` is set, and skip otherwise (CI always runs them):

```bash
java -Djava.library.path=./DynamoDBLocal_lib -jar DynamoDBLocal.jar -inMemory -port 8000
DYNAMODB_ENDPOINT=http://localhost:8000 npm test -w packages/content-dynamodb
```

See the [repository README](https://github.com/Bates-Solutions/content#readme) for the other packages.
