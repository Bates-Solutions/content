# Changelog

## [0.2.6](https://github.com/Bates-Solutions/content/compare/content-core-v0.2.5...content-core-v0.2.6) (2026-12-26)


### Features

* **content-core:** let slugify take a fallback and a host transliterator for titles with no Latin letters ([9d4bb19](https://github.com/Bates-Solutions/content/commit/9d4bb190dbc3ce120d361c3ba420e55e01822942))

### Upgrading

* **content-core:** `slugify` now takes options as its second argument, so `titles.map(slugify)` no longer type-checks (`map` passes the index there). Write `titles.map((title) => slugify(title))`.

## [0.2.5](https://github.com/Bates-Solutions/content/compare/content-core-v0.2.4...content-core-v0.2.5) (2026-12-25)


### Features

* **content-core:** add seo.canonical for a copy whose original lives elsewhere ([23f7880](https://github.com/Bates-Solutions/content/commit/23f7880e38107dca54d863b72a3e418a9b445e8b))


### Bug Fixes

* **content-core:** refuse a fragment in seo.canonical, and move its README section below the link-article example ([9febe13](https://github.com/Bates-Solutions/content/commit/9febe13746dd6892c33c0a15f68458b77d230fa5))
* **content-core:** refuse raw spaces, quotes and other characters a URL must encode in seo.canonical ([3cc33ec](https://github.com/Bates-Solutions/content/commit/3cc33ec6dd0ea429643a80d8b9e2554367e95ce5))

## [0.2.4](https://github.com/Bates-Solutions/content/compare/content-core-v0.2.3...content-core-v0.2.4) (2026-12-25)


### Features

* **content-core:** add checkWorkflowState for workflow fields written by an import ([f05ccec](https://github.com/Bates-Solutions/content/commit/f05ccec1cdad49222bf2c8617334a34e0f6c4098))


### Bug Fixes

* **content-core:** let checkWorkflowState refuse a publishedAt after now ([452f0c3](https://github.com/Bates-Solutions/content/commit/452f0c3e43eed01010075135d5987c0b75697edb))

## [0.2.3](https://github.com/Bates-Solutions/content/compare/content-core-v0.2.2...content-core-v0.2.3) (2026-12-20)


### Features

* **content-core:** add externalUrl for link articles, and hasPage ([49d513a](https://github.com/Bates-Solutions/content/commit/49d513a7064ea105defc723f4901f81b750e1c82))


### Bug Fixes

* **content-core:** require https:// in externalUrl, and let hasPage take pages ([1decb08](https://github.com/Bates-Solutions/content/commit/1decb0846c563707a61ff51d221c84b5b2829e9f))

## [0.2.2](https://github.com/Bates-Solutions/content/compare/content-core-v0.2.1...content-core-v0.2.2) (2026-12-20)


### Features

* **content-core:** add site fields to articles and pages, with JSON, depth and size checks ([aee915f](https://github.com/Bates-Solutions/content/commit/aee915f6bf41d3d2814f8d996ae275f5e1d56df5))


### Bug Fixes

* **content-core:** cap fields at the 31 levels DynamoDB stores and refuse empty keys ([1f5b829](https://github.com/Bates-Solutions/content/commit/1f5b82916c4bbfdd606a2aefc1380e3fab036c3f))
* **content-core:** refuse constructor and __proto__ keys in fields ([6ca0253](https://github.com/Bates-Solutions/content/commit/6ca02531690f440f33d243cacd93b16d40f84ede))
* **content-core:** refuse fields numbers DynamoDB cannot store as written ([b1afb84](https://github.com/Bates-Solutions/content/commit/b1afb84c0357d9f8cdb3961cc9879758a43634f0))
