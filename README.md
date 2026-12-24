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
content-lambda handlers. The module is released with the packages, as tags
`content-table-v<version>`; see its README for pinning it.

## Development

Node 22 or later. npm workspaces, no Nx.

```bash
npm install
npm run check          # format, lint, typecheck, build, tests, release script tests
npm test -w packages/content-core
```

The Terraform module has its own tests: `terraform init -backend=false && terraform test` in
`terraform/content-table` (Terraform 1.7 or later, no AWS account needed).

A JSR dry run needs the workspace imports written first (see Releasing), so run it on a copy you
can throw away, or put the jsr.json files back afterwards:

```bash
node scripts/jsr-imports.mjs
(cd packages/content-seo && npx jsr publish --dry-run --allow-dirty)
git checkout packages/*/jsr.json
```

Commits follow [Conventional Commits](https://www.conventionalcommits.org/).

## Releasing

[release-please](https://github.com/googleapis/release-please) does it, from the commit messages on
main; never bump a version or push a tag by hand.

- Commits follow Conventional Commits, scoped to the package (`feat(content-seo): ...`,
  `fix(content-core): ...`). Until a package reaches 1.0, a `feat` or `fix` is a patch release and
  a `!` or `BREAKING CHANGE:` a minor one.
- PRs merge with a merge commit (the repository allows only that). GitHub puts the PR title in
  the merge commit's message, and release-please reads it as a commit, so **PR titles are plain
  English with no Conventional Commit type** (`Add HTML import to content-tiptap`, not
  `feat(content-tiptap): ...`). A typed PR title lists its change twice in the changelog.
- release-please keeps one release PR open that bumps each changed package's `package.json`,
  `jsr.json` and `CHANGELOG.md`. A package that depends on a released one is released with it, its
  `package.json` range raised to the new version. That includes a devDependency, so a package that
  only tests against another one doesn't list it: content-seo and content-lambda import
  content-indexnow in their tests through the workspace, and `eslint.config.js` allows that import
  in tests only. Merging the release PR tags each package `<name>-v<version>`, and the Release
  workflow publishes it to JSR over GitHub OIDC, with
  provenance, each dependency before the packages that import it. No token is involved.
- The Terraform module in `terraform/content-table` is a release-please component too, named
  `content-table` (`feat(content-table): ...`). Its release is a tag `content-table-v<version>`
  and a GitHub release, with no JSR publish; release-please also updates the version in its
  README's example. It depends on no package, so it never releases with one.
- The committed `jsr.json` files list no imports of other packages in this repo:
  `scripts/jsr-imports.mjs` writes them from `package.json` just before each publish and each CI
  dry run, so the two can never disagree. A hand-written one fails the script tests.

A published version is never replaced; a fix ships as the next version. See the header of
`.github/workflows/release.yml` for the one-off setup and for recovering a failed publish.

### Versioning and 1.0

Every package is 0.x. content-core, content-dynamodb and content-lambda go to 1.0 when:

- the article and page shape has settled, with custom fields and external-link articles in;
- one site has run them in production for a month without a breaking change;
- the stored-format upgrade notes cover every step from 0.x to 1.0.

The 1.0 release is a normal PR with a `Release-As: 1.0.0` footer on a commit for each package.
content-seo, content-tiptap and content-indexnow follow when they meet the same bar.

Made by [Bates Solutions](https://bates-solutions.com/?utm_source=github&utm_medium=readme&utm_campaign=content).

## License

[MIT](LICENSE)
