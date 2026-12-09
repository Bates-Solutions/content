# @bates-solutions/content-core

The runtime-neutral core of the Bates Solutions content libraries: the content model, slug rules
and editorial workflow. Plain TypeScript with no Node, DOM or framework dependency, so it runs in
Lambda, edge runtimes and browsers.

```ts
import { isValidSlug, slugify } from '@bates-solutions/content-core';

slugify('Café crème: a guide'); // 'cafe-creme-a-guide'
isValidSlug('cafe-creme-a-guide'); // true
```

See the [repository README](https://github.com/Bates-Solutions/content#readme) for the other packages.
