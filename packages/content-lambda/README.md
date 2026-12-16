# @bates-solutions/content-lambda

Lambda handler factories for the Bates Solutions content libraries. They run the work a content
site needs on a schedule or behind an API, over a
[`@bates-solutions/content-dynamodb`](https://jsr.io/@bates-solutions/content-dynamodb) store. The
host keeps its own infrastructure, auth and table: a factory takes a store and returns a handler.

This release has the scheduled-publish runner. The admin write API and the redirect lookup follow.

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

## Publish events

The handlers take `PublishEvents`, an object with optional `published`, `unpublished` and
`urlChanged` handlers. Each receives a `ContentItem`, `{ kind: 'article', item }` or
`{ kind: 'page', item }`, so one handler can build the URL for both. The runner fires `published`;
the admin API will fire all three.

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

Use your own handlers for other work, such as purging a CDN path or triggering a static rebuild.

## Runtime

The handlers use web APIs only, with no Node built-ins, so they also run outside Lambda. They take
the time from `clock`, never from the environment.

## License

MIT
