# content-table

A Terraform module for the DynamoDB table `@bates-solutions/content-dynamodb` stores content in,
and least-privilege IAM policies for the processes that use it. It creates the table only: roles,
functions and schedules are the site's, and [`../examples/site`](../examples/site) shows one way to
wire them.

```hcl
module "content" {
  source = "git::https://github.com/Bates-Solutions/content.git//terraform/content-table?ref=content-table-v0.1.0" # x-release-please-version

  name = "blog-content"
}

resource "aws_iam_role_policy" "admin_table" {
  name   = "content-table"
  role   = aws_iam_role.admin.id
  policy = module.content.editor_policy_json
}
```

Pin `ref` to a release tag, `content-table-v<version>`, so a change here never reaches the site
unannounced. The example above shows the latest release, and release-please writes each
release's changes to CHANGELOG.md next to this file.

Requires Terraform 1.7 or later and the AWS provider 6.37 or later.

## The table

- String partition and sort keys, `pk` and `sk` by default.
- One global secondary index, `gsi1` on `gsi1pk` and `gsi1sk`, projecting ALL attributes, as the
  store requires.
- On-demand billing, point-in-time recovery and deletion protection by default.
- No TTL: the library never expires items. `ttl_attribute` is there for a host that keeps its own
  items in the same table.
- Encrypted with the AWS owned key, or `kms_key_arn`.

Pass `module.content.table_name` as the store's `tableName`, and `module.content.key_names` as its
`keyNames` when you change any name.

## Inputs

| Name                     | Default           | What it does                                                                                    |
| ------------------------ | ----------------- | ----------------------------------------------------------------------------------------------- |
| `name`                   | required          | The table's name                                                                                |
| `key_names`              | the library's     | `{ pk, sk, gsi1, gsi1pk, gsi1sk }`, as the store's `keyNames`; any left out keep their defaults |
| `billing_mode`           | `PAY_PER_REQUEST` | Or `PROVISIONED`, with `read_capacity` and `write_capacity` for the table and its index         |
| `point_in_time_recovery` | `true`            | Continuous backups                                                                              |
| `deletion_protection`    | `true`            | Refuse to delete the table                                                                      |
| `ttl_attribute`          | `null`            | An attribute to expire the host's own items by                                                  |
| `kms_key_arn`            | `null`            | A customer managed key                                                                          |
| `prefix`                 | `null`            | Limit every policy to one site's keys; see below                                                |
| `tags`                   | `{}`              | Tags for the table                                                                              |

`key_names` is checked as the store checks it: every name non-empty, the four attribute names
different, and none of them an item field (`id`, `slug`, `title`, `createdAt` and the rest) or an
attribute the store writes. A test in content-dynamodb keeps the module's list equal to the
store's, since a table's key schema can't be changed once it exists.

## Outputs

| Name                          | What it is                                      |
| ----------------------------- | ----------------------------------------------- |
| `table_name`, `table_arn`     | The table                                       |
| `index_arn`                   | Its index                                       |
| `key_names`                   | The names, shaped as the store's `keyNames`     |
| `reader_policy_json`          | For a process that only reads                   |
| `editor_policy_json`          | For the admin API, or anything else that writes |
| `publish_runner_policy_json`  | For the scheduled publish runner                |
| `redirect_lookup_policy_json` | For the redirect lookup                         |

Each policy is JSON to attach to the site's own role, as an inline policy or a managed one. The
module makes no roles, so it fits accounts with permission boundaries or IAM applied separately.

## Permissions

| Policy          | Table                                                                                           | Index   |
| --------------- | ----------------------------------------------------------------------------------------------- | ------- |
| Reader          | `GetItem`, `BatchGetItem`, `Query`                                                              | `Query` |
| Editor          | `GetItem`, `BatchGetItem`, `Query`, `PutItem`, `UpdateItem`, `DeleteItem`, `ConditionCheckItem` | `Query` |
| Publish runner  | `GetItem`, `PutItem`                                                                            | `Query` |
| Redirect lookup | `GetItem`                                                                                       |         |

- **Reader:** a site rendering pages and following redirects at build or request time.
- **Editor:** content-lambda's admin API. Writes are transactions, and DynamoDB checks each item's
  own action, hence `ConditionCheckItem`.
- **Publish runner:** finds due items on the index and publishes them with `PutItem`; term
  memberships are rewritten as `PutItem` in the same transaction. `GetItem` is for reading each
  item back for a `published` event handler, and can be dropped from a copy of the policy when
  there is none.
- **Redirect lookup:** reads redirects, slug claims and items by key.

### One site per table, or a prefix

The safe default is one table per site. Several sites can share a table under different store
prefixes; set `prefix` to the site's, and each policy gains a condition that every key it touches
starts with `<prefix>#`:

```json
"Condition": { "ForAllValues:StringLike": { "dynamodb:LeadingKeys": ["blog#*"] } }
```

Every key and index partition the store writes starts that way. This was checked against AWS on
2026-12-24, with `content-table-v0.1.0`. Each of the four policies ran in Lambda against a real table,
using the store and content-lambda's handlers. On its own prefix, every call was allowed: gets,
batch reads, index queries, and the transactions behind create, update, publish and the publish
runner. On another prefix, every call was refused, including a look-alike prefix (`blogx` against
`blog`).

The prefix keeps sites apart, not processes within a site. A policy with `PutItem`, such as the
publish runner's, can write any item under its own prefix.

## Wiring the functions

[`../examples/site`](../examples/site) is a root module that uses this one with the three
content-lambda handlers. CI validates it; it isn't applied anywhere. It shows:

- **Admin API:** an API Gateway HTTP API with a JWT authorizer (a Cognito user pool or any other
  issuer), CORS for the admin app's origins (so API Gateway answers preflights the authorizer would
  refuse), and an `ANY /{proxy+}` route to `createAdminHandler`, whose role gets
  `editor_policy_json`.
- **Publish runner:** `createPublishRunner` with a 60 second timeout and a reserved concurrency of
  1 (a variable, since an account at the default concurrency limit can't reserve any), invoked
  every minute by EventBridge Scheduler through a role allowed only `lambda:InvokeFunction` on it. Neither Scheduler nor Lambda retries a failed run, and an event
  older than a minute is dropped: the next run picks up anything missed. Its role
  gets `publish_runner_policy_json`.
- **Redirect lookup:** `createRedirectHandler` behind a function URL with `AWS_IAM` auth, reached
  through CloudFront Origin Access Control. CloudFront needs both `lambda:InvokeFunctionUrl` and
  `lambda:InvokeFunction`, each limited to the site's distribution. Its role gets
  `redirect_lookup_policy_json`. See content-lambda's README for the cache and origin settings.

Each function gets `TABLE_NAME` from `module.content.table_name` and the store prefix as
`CONTENT_PREFIX`, and AWS's basic execution role for its logs. The example keeps one table per
site, so it leaves `prefix` unset.

## Development

```sh
cd terraform/content-table
terraform init -backend=false
terraform test   # a mock provider: no AWS account needed
```

CI also runs `terraform fmt -check` and `terraform validate` on the module and the example.
