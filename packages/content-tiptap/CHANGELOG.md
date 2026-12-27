# Changelog

## [0.3.1](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.3.0...content-tiptap-v0.3.1) (2026-12-27)


### Features

* **content-tiptap:** keep tables on HTML import ([134fac1](https://github.com/Bates-Solutions/content/commit/134fac116ca8d43b0d7581db0a4779fa5ad2501b))


### Bug Fixes

* **content-tiptap:** add no second paragraph to a list item that already starts with one ([8a96483](https://github.com/Bates-Solutions/content/commit/8a964831863ba22faf5fd179993f6c073add6e69))
* **content-tiptap:** flatten tables in code blocks, keep a table that starts a list item, read no pasted column width ([8d1773a](https://github.com/Bates-Solutions/content/commit/8d1773a0fbc1c9be0d37c318c8ebc5492901e8d8))
* **content-tiptap:** keep a table that starts a list item inside a wrapper, warn on a table in a code block with tables off, leave a stored column width out of the editor ([3e622c9](https://github.com/Bates-Solutions/content/commit/3e622c94d0c07490f375d2920e19df4feab81f49))

## [0.3.0](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.5...content-tiptap-v0.3.0) (2026-12-27)


### ⚠ BREAKING CHANGES

* **content-tiptap:** the editor entry now needs @tiptap/extension-table (^3.32.3) installed beside the other TipTap packages, and offers tables by default. Pass `tables: false` to keep them out.

### Features

* **content-tiptap:** tables in the editor and renderer ([829b362](https://github.com/Bates-Solutions/content/commit/829b3622c15328b4c543b8d876cd8a12240b05e2))


### Bug Fixes

* **content-tiptap:** cap pasted table spans and drop table keys when tables are off ([0cb7cde](https://github.com/Bates-Solutions/content/commit/0cb7cdea42c38c47a1bb930b2ad5b53fea8ae279))
* **content-tiptap:** cap stored table spans in editorContent ([3a369c4](https://github.com/Bates-Solutions/content/commit/3a369c41cc215becb499962e7030ce26163fe129))

## [0.2.5](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.4...content-tiptap-v0.2.5) (2026-12-26)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.5 to ^0.2.6

## [0.2.4](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.3...content-tiptap-v0.2.4) (2026-12-25)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.4 to ^0.2.5

## [0.2.3](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.2...content-tiptap-v0.2.3) (2026-12-25)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.3 to ^0.2.4

## [0.2.2](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.1...content-tiptap-v0.2.2) (2026-12-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.2 to ^0.2.3

## [0.2.1](https://github.com/Bates-Solutions/content/compare/content-tiptap-v0.2.0...content-tiptap-v0.2.1) (2026-12-20)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @bates-solutions/content-core bumped from ^0.2.0 to ^0.2.2
