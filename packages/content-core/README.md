# @bates-solutions/content-core

The runtime-neutral core of the Bates Solutions content libraries: the content model, slug rules
and editorial workflow. Plain TypeScript with no Node, DOM or framework dependency, so it runs in
Lambda, edge runtimes and browsers.

```ts
import { isValidSlug, slugify } from '@bates-solutions/content-core';

slugify('Café crème: a guide'); // 'cafe-creme-a-guide'
isValidSlug('cafe-creme-a-guide'); // true
```

```bash
npx jsr add @bates-solutions/content-core   # Node
deno add jsr:@bates-solutions/content-core  # Deno
```

The schemas are [zod](https://zod.dev) 4 objects. Installed from JSR, zod comes in as a regular
dependency (`^4.0.0`), which npm shares with your app's own zod 4: keep the app on zod 4 so there
is one copy, and import `z` from it. The schemas keep their zod types, so a host can add fields
with `.extend()`:

```ts
import { articleSchema } from '@bates-solutions/content-core';
import { z } from 'zod';

const siteArticleSchema = articleSchema.extend({ legacyId: z.string() });
```

See the [repository README](https://github.com/Bates-Solutions/content#readme) for the other packages.
