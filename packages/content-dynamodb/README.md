# @bates-solutions/content-dynamodb

DynamoDB storage for the Bates Solutions content libraries. It stores articles and pages from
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

const { articles } = createContentStore({
  client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  tableName: process.env.TABLE_NAME ?? '',
  prefix: 'blog', // a tenant's site might use `t-42.blog`
});

const created = await articles.create(newArticle, new Date().toISOString());
if (!created.ok) throw new Error(created.error); // 'slug_taken', 'invalid', ...

const { item, rev } = created.value;
await articles.act(item.id, rev, { type: 'publish' }, actor, new Date().toISOString());
```

## The table

The store needs a string partition key and sort key, and one global secondary index with a string
partition and sort key that **projects ALL attributes**. The default names are `pk`, `sk`, and
index `gsi1` on `gsi1pk` and `gsi1sk`. A table with other names passes `keyNames`, for example
`{ pk: 'PK', sk: 'SK', gsi1: 'GSI1', gsi1pk: 'GSI1PK', gsi1sk: 'GSI1SK' }`. The four attribute
names must differ, and none may be an item field (such as `id`) or `kind` or `rev`.

The document client must keep default unmarshalling: `wrapNumbers` is refused, since revisions and
numeric fields have to come back as numbers.

Items it writes, for prefix `<p>`:

| Item               | Partition key                        | Sort key | Index partition              | Index sort key |
| ------------------ | ------------------------------------ | -------- | ---------------------------- | -------------- |
| Article or page    | `<p>#article#<id>` / `<p>#page#<id>` | `item`   | `<p>#<kind>#status#<status>` | `<time>#<id>`  |
| Article slug claim | `<p>#slug#article#<slug>`            | `slug`   |                              |                |
| Page slug claim    | `<p>#slug#page#<parentId>#<slug>`    | `slug`   |                              |                |

Ids and slugs in keys are URI-encoded. A prefix may hold only letters, digits and `_ . : -`, so one
site's keys can never fall inside another's. The index sort time is `publishedAt` for published
and archived items, `scheduledFor` for scheduled ones and `updatedAt` otherwise, in UTC. Items also
carry `kind` and `rev` attributes.

## Behaviour

- **Revisions.** Every read returns `{ item, rev }`. `update`, `act` and `remove` take the `rev`
  that was read and return `conflict` when the item has changed since, so two editors cannot
  overwrite each other.
- **Slugs.** A slug claim item is written in the same transaction as the item, so a slug cannot be
  taken twice. Article slugs are unique in the site; page slugs among their siblings. Changing
  the slug (or a page's parent) moves the claim.
- **Workflow.** Workflow fields change only through `act`, which applies content-core's
  `transition` and its role rules. `update` ignores workflow and audit fields.
- **Scheduled publishing.** `publishDue(now)` publishes scheduled items whose time has come, dated
  at their schedule; call it from a scheduled job. It returns `{ published, failed }`: a write that
  throws doesn't stop the run, and its item stays due for the next one.
- **Lists.** `list(status)` reads the index: newest first (soonest first for `scheduled`), up to
  100 a page, with an opaque cursor. Index reads are eventually consistent.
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
