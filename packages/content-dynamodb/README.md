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

## Site fields

An article or page can carry the site's own data in `fields` (see content-core's Site fields). Give
the store a schema for each kind that uses them: anything with zod's `safeParse`, such as a zod 4
object schema. The store's article and page types follow from the schemas.

```ts
import { z } from 'zod';

const recipeSchema = z.object({
  servings: z.number().int().positive(),
  steps: z.array(z.string().min(1)).max(50),
  video: z.url().optional(),
});

const store = createContentStore({
  client,
  tableName,
  prefix: 'blog',
  fields: { article: recipeSchema }, // and `page`, if pages use them
});

const created = await store.articles.create({ ...newArticle, fields: recipe }, now);
// created.value.item.fields is typed as z.infer<typeof recipeSchema>
```

- **Checked on write.** `create` and `update` run the item's schema, then the site's. A failure is
  `invalid`, with issue paths that start with `fields` (`['fields', 'steps', 2]`). The schema's
  output is stored, and must itself be JSON: a transform to a `Date` is refused. The schema must
  also return its own output unchanged, since later updates run the stored value through it again:
  a schema that turns `'12'` into `12` needs to take `12` too
  (`z.union([z.number(), z.string().transform(Number)])`), and one that scales a number is refused.
- **Refused without a schema.** A store with no schema for the kind returns `invalid` for any item
  with `fields`, so nothing is stored unchecked.
- **Replaced whole.** An update with `fields` replaces them; `fields: undefined` removes them. An
  update without `fields` keeps them, and checks them again, so it fails if the stored `fields` no
  longer pass the schema.
- **Not checked on read.** Change a schema compatibly (add optional keys), or migrate the stored
  items first. A site that wants a guard can `safeParse` what it reads.

`fields` passes through everything that takes an article. For structured data, build your own
JSON-LD node from it beside content-seo's:

```ts
import { articleJsonLd, jsonLdScript } from '@bates-solutions/content-seo';

const head = jsonLdScript([
  articleJsonLd({ site, article, authors }),
  ...(article.fields
    ? [
        {
          '@context': 'https://schema.org',
          '@type': 'Recipe',
          name: article.title,
          recipeYield: `${String(article.fields.servings)} servings`,
          recipeInstructions: article.fields.steps.map((text) => ({ '@type': 'HowToStep', text })),
        },
      ]
    : []),
]);
```

## Serving link articles

A link article (one with `externalUrl`, see content-core) is stored and listed like any other, and
`resolveSlug` still finds it, since its slug is claimed as usual. It has no page, so check
`hasPage` (content-core) before building one: redirect to `externalUrl`, or answer 404.
content-lambda's `createRedirectHandler` does this for you: a published link article's slug,
current or old, is 302 to `externalUrl`.

```ts
const article = await store.articles.resolveSlug(slug);
if (article?.item.status === 'published' && article.item.externalUrl !== undefined) {
  // new URL makes the Location header ASCII: externalUrl is stored as typed.
  return { status: 302, location: new URL(article.item.externalUrl).href };
}
```

Switching a published article between a page and a link fires no event of its own: the next site
build and its sitemap pick up the change.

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

@bates-solutions/content-lambda's `createRedirectHandler` does all of this, nested pages included,
as a Lambda handler or a function to call.

`found.item.status` is 301 or 308 for a permanent move, 302 or 307 for a temporary one
(`isTemporaryRedirect`). Each redirect is one response, and the browser follows the next one
itself.

## Taxonomy

Create terms before the articles that reference them, and a category's parent before the
category:

```ts
const { articles, categories, tags, authors } = store;

await authors.create({ id: 'a1', slug: 'sam', name: 'Sam' });
await categories.create({ id: 'c1', slug: 'recipes', name: 'Recipes' });
const sub = await categories.create({
  id: 'c2',
  slug: 'preserves',
  name: 'Preserves',
  parentId: 'c1',
});
if (!sub.ok) throw new Error(sub.error); // 'parent_missing', 'parent_cycle', 'too_deep', 'slug_taken'
await tags.create({ id: 't1', slug: 'quick', name: 'Quick' });

const created = await articles.create(
  { ...newArticle, authorIds: ['a1'], categoryIds: ['c2'], tagIds: ['t1'] },
  now
);
if (!created.ok && created.error === 'term_missing') {
  console.warn(created.missing); // every missing term, as [{ kind: 'tag', id: 't9' }]
}
```

A term's archive page and a category menu:

```ts
const page = await articles.listByTerm('category', 'c2', { limit: 10 }); // published, newest first
const next = page.cursor && (await articles.listByTerm('category', 'c2', { cursor: page.cursor }));
const mine = await articles.listByAuthor('a1', { statuses: ['draft', 'in_review'] }); // newest first
const menu = await categories.children(undefined); // top level, by name
const submenu = await categories.children('c1');
```

Removing a term needs its `rev`, like every other write:

```ts
const tag = await tags.get('t1');
const removed = tag && (await tags.remove('t1', tag.rev));
// 'in_use' while any article references the tag; a category with children gives 'has_children'
```

## Managing redirects

An admin screen adds, lists and removes path redirects. It passes `rev`, so a stale screen never
overwrites a redirect: `'new'` to add one, the `rev` it read to change one.

```ts
const added = await redirects.put({ from: '/old-post', to: '/blog/new-post', status: 301 }, now, {
  rev: 'new',
});
if (!added.ok) {
  // 'invalid' (not a path), 'self', 'loop', 'too_long', 'too_many', 'exists' (the path has one:
  // change it with its rev), 'conflict' (re-read and retry)
} else if (added.value.remaining) {
  // More redirects point at /old-post than one transaction can rewrite: put it again to
  // rewrite the next batch, until remaining is false.
}

let cursor: string | undefined;
do {
  const page = await redirects.list({ limit: 50, cursor });
  for (const { item, rev } of page.items) show(item.from, item.to, item.status, rev);
  cursor = page.cursor;
} while (cursor !== undefined);

const found = await redirects.get('/old-post');
if (found) {
  // 'not_found' if it was removed since, 'conflict' if it changed.
  const changed = await redirects.put({ from: '/old-post', to: '/blog/newer-post' }, now, {
    rev: found.rev,
  });
  if (changed.ok) await redirects.remove('/old-post', changed.value.rev);
}
```

A `to` pasted as a full URL on one of the `siteOrigins` is stored as its path, so
`https://www.example.com/blog/new-post` and `/blog/new-post` are the same target.

## Importing existing content

A site moving its posts in from elsewhere keeps their dates and old URLs:

1. **Terms first**, parents before children: authors, then categories from the top down, then
   tags. Keep the old ids if they are stable; ids are never shown in URLs.
2. **Articles and pages** go in with `importItem(item, now)`, which writes an item as it stood: in
   any status, with its own `createdAt`, `updatedAt`, `publishedAt` and `scheduledFor`, and its slug
   claim and term memberships, in one transaction. Times in any offset are stored in UTC. It skips
   the workflow's role checks, so keep it to migration scripts.
   - The workflow fields must be a state the workflow could reach (content-core's
     `checkWorkflowState`): a `published` item needs `publishedAt`, a `scheduled` one needs
     `scheduledFor`, no other status has a `scheduledFor`, and no `publishedAt` is after `now`
     (import a post still to come as `scheduled`). Anything else is `invalid`, as is a `createdAt`
     or `updatedAt` after `now`.
   - A `scheduled` item whose time has passed is published by the next `publishDue`, dated at its
     scheduled time, or at its earlier `publishedAt` if it has one (as after an unpublish).
   - `importItems(store.articles, items, now)` (or `store.pages`) imports a list, 4 at a time by
     default (`concurrency`, 1 to 25), and reports each item as `created`, `skipped` (the id is
     already there), `failed` (with the store's error, such as `slug_taken`, `term_missing` or
     `invalid` and its issues) or `threw`. It never stops part-way.
3. **Old slugs**: import the item with its **oldest** slug, then `update` it to each later slug in
   turn, dated at its last edit. Each step keeps the slug before it as a retired claim, so
   `resolveSlug` on any old slug returns the item with `moved: true` while it is published.
4. **Other old URLs** become path redirects: a different URL shape (`/news/2019/05/x`), a query
   link (`/?p=123`), or a post that was merged into another. Point each at the item's current URL,
   never at one of its old slugs: the slug redirect would send it back, and the browser loops.
5. **Run it again safely.** `importItem` never overwrites, and never brings back an item removed
   since an earlier run: an id taken by either is `exists`, which `importItems` reports as
   `skipped`. A second `put` of the same redirect stores it unchanged.

With content-tiptap's `htmlToBody` (see its "Importing HTML") converting each post's HTML, and
posts that lost something held back for a look:

```ts
import { importItems } from '@bates-solutions/content-dynamodb';
import { htmlToBody } from '@bates-solutions/content-tiptap/import';

const now = new Date().toISOString();
const ready = [];
for (const old of oldPosts) {
  let converted;
  try {
    converted = htmlToBody(old.html, { parser });
  } catch (error) {
    // A TypeError: HTML no body can hold. Hold the post back rather than stop the import.
    console.error(old.slug, error);
    continue;
  }
  const { body, warnings } = converted;
  if (warnings.length > 0) {
    console.warn(
      old.slug,
      warnings.map((w) => w.message)
    );
    continue;
  }
  ready.push({
    id: old.id,
    slug: old.slug,
    title: old.title,
    body,
    authorIds: [old.authorId],
    categoryIds: old.categoryIds,
    tagIds: old.tagIds,
    ownerId: old.authorId,
    status: 'published' as const,
    createdAt: old.created,
    updatedAt: old.modified,
    publishedAt: old.published,
  });
}

for (const outcome of await importItems(store.articles, ready, now)) {
  if (outcome.result === 'failed') console.error(outcome.id, outcome.failure);
  if (outcome.result === 'threw') console.error(outcome.id, outcome.error);
}

await store.redirects.put({ from: '/?p=123', to: '/blog/summer-events-2025' }, now);
```

An import needs the same permissions as any writer (see Permissions).

## Item history

Every content change to an article or page (`update`, `restore`) keeps the version it replaces.
Workflow actions and scheduled publishing change no content, so they keep nothing. The store keeps
the last 20 versions per item; set `history.keep` to keep from 0 (none) to 50:

```ts
const store = createContentStore({ client, tableName, prefix: 'blog', history: { keep: 30 } });

const { items, cursor } = await store.articles.history('a1'); // newest first, no bodies
const old = await store.articles.historyAt('a1', items[0].rev); // { item, rev }, body included
const back = await store.articles.restore('a1', rev, items[0].rev, new Date().toISOString());
```

- **Entries.** `history(id, { limit, cursor })` gives `{ rev, updatedAt, title, slug, status }`
  for each version, newest first; `rev` is the item's revision when that version was current.
  An item that doesn't exist has none.
- **Restore.** `restore(id, rev, from, now)` writes the content of the version kept at `from` over
  the item at `rev`, as an `update` would: a new revision, the same checks (`slug_taken`,
  `term_missing`, `invalid` against the store's fields schema now), and the version it replaces
  kept. The workflow fields, the owner and `createdAt` stay as they are now, so restoring a
  published article keeps it published. `not_found` when the item or that version is gone.
- **Cost.** With history on, each content change writes two more items in its transaction: the
  kept version, and the delete of the oldest one once the item has `keep`. That is a full copy of the item,
  body included, so storage grows to about `keep + 1` times the item's size. The largest write,
  an article swapping every term at the caps and moving its slug, is 95 of DynamoDB's 100
  transaction items, or 96 while a lowered `keep` catches up.
- **Changing `keep`.** Each item's record lists the revs it has kept, so pruning and `remove`
  follow the list, whatever workflow actions did to the revision in between. A larger `keep`
  applies from the next change. A smaller one drops at most two of the oldest versions per change
  until the item is within it, so a transaction never grows by more than that. `remove` deletes
  every version the item lists.

## Working copy

An article or page can have one working copy: changes saved apart from the item, which stays as it
is until they are applied. It is for autosave, so an editor's unsaved work survives a closed tab
without touching the live item. One copy per item, shared by everyone editing it; the newest save
wins.

```ts
await store.articles.saveWorking('a1', rev, { title: 'New title', body }, authorId, now);
const copy = await store.articles.getWorking('a1'); // { changes, baseRev, savedAt, savedBy, saveId }
const applied = await store.articles.applyWorking('a1', rev, now, copy.saveId); // as an update
await store.articles.discardWorking('a1', copy.saveId); // only that save
```

- **Saving.** `changes` are content fields as for `update`, `null` clearing an optional one; they
  aren't checked until applied. `rev` is the item's revision they were made from. A save is kept
  even when the item has moved on since, so no work is lost. `not_found` when the item isn't there.
  Each save gets a new `saveId`. A save that meets another write to the item (an edit, an action)
  is tried again a few times, then `conflict`; saving again is safe.
- **Applying.** `applyWorking(id, rev, now)` writes the changes over the item at `rev` as an
  `update` does (the same checks, and the version it replaces kept in history) and drops the copy,
  in one transaction. `conflict` when the item isn't at `rev`, the copy was made from another
  revision, or someone saved it again meanwhile; the copy stays. Pass the `saveId` the client read
  to apply only that save: another editor's newer save is then a `conflict`, never applied unseen. A refused change (`slug_taken`,
  `invalid`, ...) leaves it too.
- **Discarding.** `discardWorking(id)` drops the copy. With a `saveId`, it drops only that save:
  `conflict` when a newer one has replaced it, which stays, so dropping what one editor saw never
  loses another's later work. No copy at all is done either way. A discard that meets a save or
  apply in flight is tried again a few times, then `conflict`.
- **What leaves it alone.** Workflow actions and scheduled publishing don't touch the copy, but
  they move the item's revision, so a copy made before them applies as a `conflict`: read it,
  then save it again from the new revision. `remove` deletes it, and an item created again under
  the same id never sees the old one.
- **Cost.** One item per copy, up to the item's size, rewritten whole on every save (a transaction, so
  about twice a plain write, plus a check on the item): space autosaves out, say on a pause in
  typing or every few seconds, rather than on every keystroke. Applying adds one delete to the update's
  transaction (96 of 100 at most, 97 while a lowered `keep` catches up), and `remove` one more
  (83 at most).

## The table

The store needs a string partition key and sort key, and one global secondary index with a string
partition and sort key that **projects ALL attributes**. The default names are `pk`, `sk`, and
index `gsi1` on `gsi1pk` and `gsi1sk`. A table with other names passes `keyNames`, for example
`{ pk: 'PK', sk: 'SK', gsi1: 'GSI1', gsi1pk: 'GSI1PK', gsi1sk: 'GSI1SK' }`. The four attribute
names must differ, and none may be an item field (such as `id`, or a redirect's `from`, `to` and
`status`) or `kind`, `rev`, `version`, `articleId`, `refVersion`, `retired`, `incarnation`,
`removed`, `keptRevs` or `working`.

The document client must keep default unmarshalling: `wrapNumbers` is refused, since revisions and
numeric fields have to come back as numbers.

Items it writes, for prefix `<p>`:

| Item                         | Partition key                                            | Sort key      | Index partition                        | Index sort key |
| ---------------------------- | -------------------------------------------------------- | ------------- | -------------------------------------- | -------------- |
| Article or page              | `<p>#article#<id>` / `<p>#page#<id>`                     | `item`        | `<p>#<kind>#status#<status>`           | `<time>#<id>`  |
| Article slug claim           | `<p>#slug#article#<slug>`                                | `slug`        |                                        |                |
| Page slug claim              | `<p>#slug#page#<parentId>#<slug>`                        | `slug`        |                                        |                |
| Category, tag or author      | `<p>#category#<id>` / `<p>#tag#<id>` / `<p>#author#<id>` | `item`        | `<p>#<kind>#all`                       | `<name>#<id>`  |
| Term slug claim              | `<p>#slug#<kind>#<slug>`                                 | `slug`        |                                        |                |
| Category child entry         | `<p>#category#children#<parentId>`                       | `<name>#<id>` |                                        |                |
| Category tree version        | `<p>#category#tree`                                      | `tree`        |                                        |                |
| Term membership              | `<p>#terms#<kind>#<termId>`                              | `<articleId>` | `<p>#article#<kind>#<termId>#<status>` | `<time>#<id>`  |
| Path redirect                | `<p>#redirect#<from>`                                    | `redirect`    | `<p>#redirect#to#<to>`                 | `<from>`       |
| Redirect list entry          | `<p>#redirect#all`                                       | `<from>`      |                                        |                |
| Kept article or page version | `<p>#history#article#<id>` / `<p>#history#page#<id>`     | `<rev>`       |                                        |                |
| Working copy                 | `<p>#working#article#<id>` / `<p>#working#page#<id>`     | `working`     |                                        |                |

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
membership is one article's reference to one term. A published article's memberships carry
index keys under `published`, so a term's archive partition holds its published articles and
nothing else. An author membership carries index keys in every status, under the article's status. A term an
article has referenced carries `refVersion`, which each new reference moves on.
Removing an article, page, term or redirect leaves a tombstone at its key: `kind`, `rev` (one past
the removed item's last) and `removed: true`, plus `from` for a redirect, and no index keys. Reads
treat it as missing. It stays for good, one small item per removed id or path.
An article or page with kept versions lists their revs in `keptRevs`, oldest first. A kept version
is the item as it was, with `kind: 'history'`, the `rev` it had and its `incarnation`; `<rev>` in its sort key is the number padded to 16 digits, so versions sort by it.
A working copy holds its `changes`, `baseRev`, `savedAt`, `savedBy` and `saveId` under `working`, with the
item's `incarnation`; a copy whose incarnation isn't the item's is ignored.

## Behaviour

- **Revisions.** Every read returns `{ item, rev }`. `update`, `act` and `remove` take the `rev`
  that was read and return `conflict` when the item has changed since, so two editors cannot
  overwrite each other. A removed item's id may be used again: the new item's revisions carry on
  from the removed one's (it starts at 3 after an item removed at 1), so a `rev` read before the
  remove never matches it, and a write with one returns `conflict`.
- **Read consistency.** Reads by key are strongly consistent, so a write is seen at once.
  `get` on articles, pages and redirects, and `resolveSlug` on articles and pages, take
  `{ consistent: false }` to read eventually consistent instead, at half the read cost: for public
  lookups whose answers are cached anyway. Such a read may miss a write made in the last second or
  so, and a slug lookup then answers as before the write, or not at all.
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
  - `remove` deletes the item's current claim only. Its retired claims stay behind,
    resolve to nothing, and can be taken over. An item created later with the same id has a new
    `incarnation`, so they don't lead to it either.
  - A current slug resolves whenever it is the item's current one. A version before 0.4 drops the
    `incarnation` when it rewrites an item; the item's current slug still resolves, but the old
    slugs it had under 0.4 resolve to nothing.
- **Path redirects.** `redirects` has `put`, `get`, `remove` and `list`.
  `put({ from, to, status }, now, { rev })` adds a redirect or changes the one from that path; `status` is
  301 (the default), 302, 307 or 308. `from` and a path `to` are normalized first, so `/Old/` and
  `/Old#top` are one redirect. With `siteOrigins`, a `to` that is a URL on one of the site's
  origins is stored as its path, so a loop through it is caught; a path holds no `#fragment`, so
  the fragment is dropped. Any other URL is stored as it is. `get(path)` normalizes the path and reads strongly consistent. `remove(from, rev)` is
  conditioned on the revision, like the other repositories, and leaves redirects to the path as
  they are. As for items, a path removed and given a redirect again carries on from the removed
  redirect's revisions. `list()` pages through every redirect by the path it comes from.
  - `put`'s optional `rev` is the revision the caller read, checked in the put's own transaction:
    a number fails with `not_found` when the path has no redirect and `conflict` when it has moved
    on, and `'new'` fails with `exists` when the path already has one. Without it, `put` changes
    whatever is there, as an import wants.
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
  100 a page, with an opaque cursor. Index reads are eventually consistent. `list(statuses)` takes
  several statuses and merges them newest first by each one's index time, `scheduled` included:
  one Query per status a page, each up to the limit. A list repeated status counts once; an empty
  list or an unknown status throws a `RangeError`, and a cursor is only good for the same statuses.
- **By author.** `articles.listByAuthor(authorId, { statuses })` lists an author's articles in the
  given statuses (all five by default), merged newest first as above. It reads the author's index,
  then the articles, and leaves out any the index still lists that have since changed status or
  dropped the author. An unpublished article's author memberships are indexed too, so saving one
  with authors writes them in a transaction alongside the article, one item per author.
  `articles.reindexAuthorMemberships()` indexes articles saved before this: see Upgrading.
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
- **Errors.** Expected outcomes come back as `{ ok: false, error }`; DynamoDB and network failures
  throw.
- **Item size.** DynamoDB items are capped at 400 KB, body included.

## Permissions

A process that only reads (a public site rendering pages and following redirects) needs
`dynamodb:GetItem`, `dynamodb:Query` and `dynamodb:BatchGetItem` on the table and its `gsi1`
index. A process that writes (an admin API) also needs `dynamodb:PutItem`,
`dynamodb:UpdateItem`, `dynamodb:DeleteItem` and `dynamodb:ConditionCheckItem` on the table: writes
are transactions, and DynamoDB checks each item's own action. The scheduled-publish job needs less:
see content-lambda's "Scheduled publishing".

The repo's [`terraform/content-table`](../../terraform/content-table) module creates the table and
outputs an IAM policy for each of these processes.

## Upgrading to 0.7

0.7 keeps earlier versions of articles and pages (see "Item history"), and history is on by
default: each content change writes two more items, and storage grows with `keep`. The article and
page repositories also gain `history`, `historyAt` and `restore`, so a host's own implementation
or test fake of `ItemRepository` needs them.

Only 0.7 keeps the list of kept versions (`keptRevs`) on each item. A writer still on 0.6 that
edits an item drops that list, and the versions it named are then never pruned or removed. So
deploy with `history: { keep: 0 }` first, and turn history on once every process that writes the
table (admin API, publish runner, import tools) runs 0.7. A reader on 0.6 shows `keptRevs` as an
extra field on items with history.

Rolling back to 0.6 after history was on strands the same way: every item 0.6 edits keeps its
versions for good, still listed by `history` and restorable once 0.7 is back, and `remove` leaves
them in the table. To roll back cleanly, set `history: { keep: 0 }` and let edits drain the lists
first, or accept the stray versions; they cost storage only.

## Upgrading from 0.6.7 or earlier

Author lists need an index entry for each author of an unpublished article, which 0.6.7 and
earlier didn't write. After every writer runs the new version, call
`store.articles.reindexAuthorMemberships()` once. It walks the draft, in-review, scheduled and
archived articles and writes their author entries, each article checked against its `rev` and
read again when a save lands meanwhile. It returns `{ updated, conflicts }`: the ids in
`conflicts` kept changing through every retry, so run it again until `conflicts` is empty.
Running it again is safe. Until it has run, `listByAuthor` misses those articles.

## Upgrading from 0.2 to 0.6

Each version changes what is stored, so upgrade one step at a time, in this order, and deploy each
step to every process using the table before the next.

**Before you start.** Each step reserves more attribute names, and `createContentStore` throws a
`RangeError` when `keyNames` uses one: `articleId` and `refVersion` (0.3), `retired` and
`incarnation` (0.4), `from` and `to` (0.5), `removed` (0.6). Rename the table's keys first if any
clash. 0.3 and
0.5 add `StoreError` values, so an exhaustive `switch` on `error` stops compiling until it handles
them: that is the list of results the host must now show.

**0.2 to 0.3: term references.**

- An article may reference only terms that exist. Create authors, categories and tags before
  articles, and handle `term_missing` and its `missing` list in the editor. A term remove now
  returns `in_use` while any article references it.
- 0.3 keeps an index of each article's terms (term memberships), and doesn't build it for articles
  0.2 wrote. Those articles are missing from archives, and their terms can be removed under them.
  A table holding 0.2 articles needs them copied: read every article and term with the 0.2 store
  and import them into a new prefix with 0.6, as [Importing existing content](#importing-existing-content)
  describes, then point the host at the new prefix. Delete the old prefix's items once the new one
  is live.
- A table with no 0.2 articles needs nothing.

**0.3 to 0.4: slug-change redirects.**

- 0.4 keeps the old slug claim when an item's slug changes, marked retired. 0.3 doesn't know that
  mark: it treats an old slug as current, can return an unrelated item that reuses a removed
  item's id, and refuses to take a retired slug (`slug_taken`).
- So **move every reader to 0.4 before any writer**: first the public site and anything else that
  only reads, then the admin API and the scheduled-publish job.
- Then route old slugs: `resolveSlug` returns `moved: true` for an old one, and the host answers
  with a 301 to the item's current URL (see [Serving redirects](#serving-redirects)).
  `getBySlug` still finds current slugs only.
- To roll back to 0.3, first delete the slug claims carrying `retired: true`; the old slugs then
  stop redirecting.

**0.4 to 0.5: path redirects.**

- 0.5 adds redirect items under `<p>#redirect#` and changes nothing else, so readers and writers
  can move in any order, and a 0.4 process ignores the redirects.
- Pass `siteOrigins`, every origin the site answers on, so a pasted full URL is stored as a path
  and loops through it are caught.
- Look up path redirects before slugs when serving a request, and add an admin screen to manage
  them (see [Managing redirects](#managing-redirects)).
- To roll back to 0.4, stop serving redirects; the items can stay.

**0.5 to 0.6: revisions never reused.**

- 0.6 leaves a tombstone where it removes an item or redirect, so an id or path used again carries
  on from the removed one's revisions. 0.5 doesn't know tombstones: it reads one as a live item
  with no fields. Its creates fail at a tombstoned id (`exists`, or `conflict` for a redirect),
  it accepts a removed term or category as an article's term or a category's parent, it can
  remove a tombstone (so that id or path starts again at revision 1), and a 0.5 redirect put that
  looks up a tombstoned path throws.
- So **move every reader to 0.6 before any writer**, as for 0.4, and **remove nothing while any
  0.5 writer is still running**: switch all writers in one deploy, or hold removes until the last
  0.5 writer is gone. Revisions are never reused from then on.
- Items removed before 0.6 left no tombstone; an id or path reused after them starts at revision
  1, as before.
- To roll back to 0.5: move every writer back first, so no new tombstones appear; then delete the
  tombstones; then move the readers. Tombstones have no index keys, so find them with a Scan
  filtered on `removed = true` and a partition key beginning with the site's prefix.

## Development

The integration tests run against [DynamoDB Local](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.html)
when `DYNAMODB_ENDPOINT` is set, and skip otherwise (CI always runs them):

```bash
java -Djava.library.path=./DynamoDBLocal_lib -jar DynamoDBLocal.jar -inMemory -port 8000
DYNAMODB_ENDPOINT=http://localhost:8000 npm test -w packages/content-dynamodb
```

See the [repository README](https://github.com/Bates-Solutions/content#readme) for the other packages.

Made by [Bates Solutions](https://bates-solutions.com/?utm_source=jsr&utm_medium=readme&utm_campaign=content-dynamodb).
