# Changelog

## [0.6.8](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.7...content-dynamodb-v0.6.8) (2026-12-26)


### Features

* **content-dynamodb:** list several statuses at once and an author's articles in any status ([30b1903](https://github.com/Bates-Solutions/content/commit/30b1903ccd373038aaffeb2f15fe4a8bfae9fbc9))


### Upgrading

* **content-dynamodb:** author index entries are now kept in every status. Once every writer runs 0.6.8, call `store.articles.reindexAuthorMemberships()` once, and again while `conflicts` is not empty, so `listByAuthor` finds articles saved by 0.6.7 or earlier. Saving an unpublished article now also writes one index entry per author, in a transaction.

## [0.6.7](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.6...content-dynamodb-v0.6.7) (2026-12-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.5 to ^0.2.6

## [0.6.6](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.5...content-dynamodb-v0.6.6) (2026-12-25)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.4 to ^0.2.5

## [0.6.5](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.4...content-dynamodb-v0.6.5) (2026-12-25)


### Features

* **content-dynamodb:** add importItem on articles and pages, and importItems for a list ([1f75e99](https://github.com/Bates-Solutions/content/commit/1f75e997de09069504b9f5762392452e2ab6389f))


### Bug Fixes

* **content-dynamodb:** refuse import audit times after now, and check now before any write ([cadfe68](https://github.com/Bates-Solutions/content/commit/cadfe68c268667a4cfa8d5a13eb8cdb9ef995d18))
* **content-dynamodb:** take now in importItem, refuse removed ids, and catch htmlToBody errors in the recipe ([314bfbd](https://github.com/Bates-Solutions/content/commit/314bfbd68a8d674d07970b35c354357d0108476e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.3 to ^0.2.4

## [0.6.4](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.3...content-dynamodb-v0.6.4) (2026-12-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.2 to ^0.2.3

## [0.6.3](https://github.com/Bates-Solutions/content/compare/content-dynamodb-v0.6.2...content-dynamodb-v0.6.3) (2026-12-20)


### Features

* **content-dynamodb:** store site fields checked by a host schema per kind ([1b97e12](https://github.com/Bates-Solutions/content/commit/1b97e12779091f2a1f2727d52d5079e98b9e1027))


### Bug Fixes

* **content-core:** refuse fields numbers DynamoDB cannot store as written ([b1afb84](https://github.com/Bates-Solutions/content/commit/b1afb84c0357d9f8cdb3961cc9879758a43634f0))
* **content-dynamodb:** refuse a fields schema that changes its own output ([21c17c3](https://github.com/Bates-Solutions/content/commit/21c17c3a3fb89b5ff723887014e39e36317b8070))
* **content-dynamodb:** refuse a fields schema that refuses its own output ([3f1ca04](https://github.com/Bates-Solutions/content/commit/3f1ca04df45700fb6507447ad46932768ba8df85))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.1 to ^0.2.2
