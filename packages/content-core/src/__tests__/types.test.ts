// Type guards for the explicit schema annotations in `schemas.ts`. JSR needs
// those annotations, and a widened one (say `z.ZodObject` without its shape)
// would still compile and parse while turning a public type into `unknown`.
// These assertions run under `npm run typecheck`, which covers the test files.
import { describe, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import type { RedirectStatus, redirectSchema } from '../redirect.js';
import { articleSchema, idSchema } from '../schemas.js';
import type {
  BodyNode,
  ContentStatus,
  Fields,
  authorSchema,
  bodySchema,
  categorySchema,
  contentStatusSchema,
  imageSchema,
  pageSchema,
  seoSchema,
  slugSchema,
  tagSchema,
  timestampSchema,
} from '../schemas.js';

interface Image {
  url: string;
  alt: string;
  width?: number | undefined;
  height?: number | undefined;
}

interface Seo {
  title?: string | undefined;
  description?: string | undefined;
  image?: Image | undefined;
  noindex?: boolean | undefined;
  canonical?: string | undefined;
}

interface Body {
  type: 'doc';
  content: BodyNode[];
}

interface Workflow {
  status: ContentStatus;
  ownerId: string;
  scheduledFor?: string | undefined;
  publishedAt?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

/** An article as parsed; on input, `body` is `unknown` until the depth check passes. */
interface Article<B> extends Workflow {
  id: string;
  slug: string;
  title: string;
  excerpt?: string | undefined;
  body: B;
  featuredImage?: Image | undefined;
  authorIds: string[];
  categoryIds: string[];
  tagIds: string[];
  seo?: Seo | undefined;
  externalUrl?: string | undefined;
  fields?: Fields | undefined;
}

interface Page<B> extends Workflow {
  id: string;
  slug: string;
  title: string;
  body: B;
  parentId?: string | undefined;
  order?: number | undefined;
  seo?: Seo | undefined;
  fields?: Fields | undefined;
}

interface Category {
  id: string;
  slug: string;
  name: string;
  description?: string | undefined;
  parentId?: string | undefined;
}

interface Tag {
  id: string;
  slug: string;
  name: string;
  description?: string | undefined;
}

interface Author {
  id: string;
  slug: string;
  name: string;
  bio?: string | undefined;
  avatar?: Image | undefined;
  userId?: string | undefined;
}

interface Redirect {
  from: string;
  to: string;
  status: RedirectStatus;
  createdAt: string;
  updatedAt: string;
}

interface RedirectInput {
  from: string;
  to: string;
  status?: RedirectStatus | undefined;
  createdAt: string;
  updatedAt: string;
}

interface Extended extends Article<Body> {
  legacyId: string;
}

describe('schema types', () => {
  it('parse to the documented shapes', () => {
    expectTypeOf<z.output<typeof contentStatusSchema>>().toEqualTypeOf<ContentStatus>();
    expectTypeOf<z.output<typeof idSchema>>().toEqualTypeOf<string>();
    expectTypeOf<z.output<typeof timestampSchema>>().toEqualTypeOf<string>();
    expectTypeOf<z.output<typeof slugSchema>>().toEqualTypeOf<string>();
    expectTypeOf<z.output<typeof bodySchema>>().toEqualTypeOf<Body>();
    expectTypeOf<z.output<typeof imageSchema>>().toEqualTypeOf<Image>();
    expectTypeOf<z.output<typeof seoSchema>>().toEqualTypeOf<Seo>();
    expectTypeOf<z.output<typeof articleSchema>>().toEqualTypeOf<Article<Body>>();
    expectTypeOf<z.output<typeof pageSchema>>().toEqualTypeOf<Page<Body>>();
    expectTypeOf<z.output<typeof categorySchema>>().toEqualTypeOf<Category>();
    expectTypeOf<z.output<typeof tagSchema>>().toEqualTypeOf<Tag>();
    expectTypeOf<z.output<typeof authorSchema>>().toEqualTypeOf<Author>();
    expectTypeOf<z.output<typeof redirectSchema>>().toEqualTypeOf<Redirect>();
    expectTypeOf<RedirectStatus>().toEqualTypeOf<301 | 302 | 307 | 308>();
  });

  it('accept the documented inputs', () => {
    expectTypeOf<z.input<typeof bodySchema>>().toEqualTypeOf<unknown>();
    expectTypeOf<z.input<typeof imageSchema>>().toEqualTypeOf<Image>();
    expectTypeOf<z.input<typeof seoSchema>>().toEqualTypeOf<Seo>();
    expectTypeOf<z.input<typeof articleSchema>>().toEqualTypeOf<Article<unknown>>();
    expectTypeOf<z.input<typeof pageSchema>>().toEqualTypeOf<Page<unknown>>();
    expectTypeOf<z.input<typeof categorySchema>>().toEqualTypeOf<Category>();
    expectTypeOf<z.input<typeof tagSchema>>().toEqualTypeOf<Tag>();
    expectTypeOf<z.input<typeof authorSchema>>().toEqualTypeOf<Author>();
    expectTypeOf<z.input<typeof redirectSchema>>().toEqualTypeOf<RedirectInput>();
  });

  it('keep object methods for hosts', () => {
    const _extended = articleSchema.extend({ legacyId: idSchema });
    expectTypeOf<z.output<typeof _extended>>().toEqualTypeOf<Extended>();
  });
});
