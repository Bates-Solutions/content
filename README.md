# Bates Solutions content libraries

WordPress-style content features for TypeScript apps on AWS and DynamoDB: articles, standalone
pages, categories, tags and authors, an editorial workflow (draft, in review, scheduled,
published), slug-change redirects, RSS, sitemaps and JSON-LD, and a TipTap editor with a portable
block format.

The libraries add these features to an existing app. They don't replace it: the host app keeps its
own framework, admin screens, public templates, auth and infrastructure, and calls into the
libraries for the content model, storage and feeds.

**Status:** early development. Packages publish to [JSR](https://jsr.io/@bates-solutions) under
the MIT license as they become ready.

```bash
npx jsr add @bates-solutions/content-core       # Node
deno add jsr:@bates-solutions/content-core      # Deno
```

## Design

- **One instance is one site.** The host passes a DynamoDB table name and a key prefix. A
  multi-tenant app gives each tenant's site its own prefix; the libraries have no multi-site
  concept of their own.
- **Framework-free core.** The model, workflow and generators are plain TypeScript with no
  framework or Node dependency, so they run in Lambda, edge runtimes and browsers. Angular and
  React apps add thin bindings of their own.
- **AWS-only storage.** DynamoDB is the one storage backend, with the AWS SDK as a peer dependency.

## Packages

| Package                                                          | Contents                                                         | State   |
| ---------------------------------------------------------------- | ---------------------------------------------------------------- | ------- |
| [`@bates-solutions/content-core`](packages/content-core)         | Types and schemas, workflow, slugs and redirects                 | Started |
| [`@bates-solutions/content-indexnow`](packages/content-indexnow) | IndexNow submit, sitemap-diff CLI, publish hooks                 | Started |
| [`@bates-solutions/content-seo`](packages/content-seo)           | Sitemaps, robots.txt, RSS feeds, head meta and JSON-LD           | Started |
| [`@bates-solutions/content-dynamodb`](packages/content-dynamodb) | DynamoDB repository, keyed by table name and prefix              | Started |
| [`@bates-solutions/content-lambda`](packages/content-lambda)     | Handler factories: admin write API, scheduled publish, redirects | Started |
| [`@bates-solutions/content-tiptap`](packages/content-tiptap)     | TipTap extensions and schema, blocks-to-HTML renderer            | Started |

## Infrastructure

[`terraform/content-table`](terraform/content-table) is a Terraform module for the DynamoDB table
the store uses, with least-privilege IAM policies for a reader, the admin API, the publish runner
and the redirect lookup. [`terraform/examples/site`](terraform/examples/site) wires it to the three
content-lambda handlers.

## Development

Node 22 or later. npm workspaces, no Nx.

```bash
npm install
npm run check          # format, lint, typecheck, build, test
npm test -w packages/content-core
```

The Terraform module has its own tests: `terraform init -backend=false && terraform test` in
`terraform/content-table` (Terraform 1.7 or later, no AWS account needed).

Commits follow [Conventional Commits](https://www.conventionalcommits.org/).

## Publishing

Each package with a `jsr.json` publishes to JSR. Bump the version in its `jsr.json` and
`package.json` together in a PR, merge it, then run the Publish workflow (Actions, Publish, Run
workflow) for that package. CI runs a JSR dry run on every PR.

Made by [Bates Solutions](https://bates-solutions.com/?utm_source=github&utm_medium=readme&utm_campaign=content).

## License

[MIT](LICENSE)
