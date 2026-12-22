# Changelog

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
