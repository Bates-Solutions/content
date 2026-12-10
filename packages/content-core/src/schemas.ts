import { z } from 'zod';
import { MAX_SLUG_LENGTH, isValidSlug } from './slug.js';

// Every exported schema carries an explicit type: JSR publishes the source and
// rejects inferred ("slow") types on exports. The types are the concrete zod
// classes, not `z.ZodType<T>`, so hosts keep `.extend()`, `.shape` and friends.
// Field docs live on those types, since that is where consumers and JSR read them;
// `__tests__/types.test.ts` pins the parsed types.

/** Statuses an article or page moves through. See `workflow.ts` for the moves. */
export const CONTENT_STATUSES = [
  'draft',
  'in_review',
  'scheduled',
  'published',
  'archived',
] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export const contentStatusSchema: z.ZodEnum<{ [S in ContentStatus]: S }> = z.enum(CONTENT_STATUSES);

/** An id the host assigns (a ULID or UUID); the library only needs it non-empty. */
export const idSchema: z.ZodString = z.string().min(1).max(128);

/** ISO 8601 timestamp with an offset, as stored and compared. */
export const timestampSchema: z.ZodISODateTime = z.iso.datetime({ offset: true });

export const slugSchema: z.ZodString = z
  .string()
  .max(MAX_SLUG_LENGTH)
  .refine(isValidSlug, { error: 'Slug must be lower case letters and digits joined by hyphens' });

/**
 * A rich-text node in the stored body: TipTap's (ProseMirror's) JSON document
 * format. The shape is checked here; which node and mark types are allowed is
 * the editor package's concern, so a host can add its own blocks.
 */
export interface BodyNode {
  type: string;
  attrs?: Record<string, unknown> | undefined;
  content?: BodyNode[] | undefined;
  marks?: { type: string; attrs?: Record<string, unknown> | undefined }[] | undefined;
  text?: string | undefined;
}

/**
 * Deepest node nesting a body may have. Real documents stay under ten (a list
 * in a quote in a table cell); the limit stops a crafted body from overflowing
 * the stack in the recursive schema, or in a renderer later.
 */
export const MAX_BODY_DEPTH = 64;

/** Walks `content` arrays without recursion; true when nesting exceeds `max`. */
function nestsDeeperThan(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, depth] = next;
    if (depth > max) return true;
    if (typeof node !== 'object' || node === null || !('content' in node)) continue;
    const { content } = node;
    if (Array.isArray(content)) for (const child of content) stack.push([child, depth + 1]);
  }
  return false;
}

export const bodyNodeSchema: z.ZodType<BodyNode> = z.lazy(() =>
  z.object({
    type: z.string().min(1),
    attrs: z.record(z.string(), z.unknown()).optional(),
    content: z.array(bodyNodeSchema).optional(),
    marks: z
      .array(
        z.object({ type: z.string().min(1), attrs: z.record(z.string(), z.unknown()).optional() })
      )
      .optional(),
    text: z.string().optional(),
  })
);

type BodyRootSchema = z.ZodObject<{
  type: z.ZodLiteral<'doc'>;
  content: z.ZodArray<z.ZodType<BodyNode>>;
}>;

/**
 * A whole stored body: a `doc` node at the root, nested no deeper than
 * {@link MAX_BODY_DEPTH}. The depth is checked first, without recursion, so a
 * hostile body fails validation instead of throwing.
 */
export const bodySchema: z.ZodPipe<z.ZodUnknown, BodyRootSchema> = z
  .unknown()
  .refine((value) => !nestsDeeperThan(value, MAX_BODY_DEPTH), {
    error: `Body is nested deeper than ${String(MAX_BODY_DEPTH)} levels`,
    abort: true,
  })
  .pipe(
    z.object({
      type: z.literal('doc'),
      content: z.array(bodyNodeSchema),
    })
  );
export type Body = z.infer<typeof bodySchema>;

/** Only web URLs: an image URL ends up in `src` and `og:image`, so no `javascript:` or `data:`. */
const webUrlSchema = z.url({ protocol: /^https?$/ });

type OptionalString = z.ZodOptional<z.ZodString>;
type OptionalNumber = z.ZodOptional<z.ZodNumber>;
type OptionalImage = z.ZodOptional<typeof imageSchema>;
type OptionalSeo = z.ZodOptional<typeof seoSchema>;
type OptionalTimestamp = z.ZodOptional<z.ZodISODateTime>;
type IdArray = z.ZodArray<z.ZodString>;

/** Most authors one article credits. */
export const MAX_ARTICLE_AUTHORS = 5;
/** Most categories one article sits in. */
export const MAX_ARTICLE_CATEGORIES = 10;
/** Most tags one article carries. */
export const MAX_ARTICLE_TAGS = 15;
/**
 * Most terms (authors, categories and tags together) one article references.
 * The store writes one index entry per term in the article's own transaction,
 * and DynamoDB caps a transaction at 100 items, so the lists are capped.
 */
export const MAX_ARTICLE_TERMS: number =
  MAX_ARTICLE_AUTHORS + MAX_ARTICLE_CATEGORIES + MAX_ARTICLE_TAGS;

/**
 * Up to `max` term ids, each at most once. A per-list check, not one on the
 * article: depending on the zod 4 version, `.extend()` on an object schema with
 * refinements drops them or throws.
 */
function termIds(max: number, min = 0): IdArray {
  return z
    .array(idSchema)
    .min(min)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length, { error: 'Ids must not repeat' });
}

export const imageSchema: z.ZodObject<{
  url: z.ZodURL;
  alt: z.ZodString;
  width: OptionalNumber;
  height: OptionalNumber;
}> = z.object({
  url: webUrlSchema,
  alt: z.string().max(500),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type Image = z.infer<typeof imageSchema>;

/** Per-item overrides for the page title, meta description and social image. */
export const seoSchema: z.ZodObject<{
  title: OptionalString;
  description: OptionalString;
  image: OptionalImage;
  noindex: z.ZodOptional<z.ZodBoolean>;
}> = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  image: imageSchema.optional(),
  noindex: z.boolean().optional(),
});
export type Seo = z.infer<typeof seoSchema>;

/**
 * The shape of the fields every article and page carries; see `workflowFields`.
 * A type alias, not an interface: zod object shapes need an index signature.
 */
type WorkflowShape = {
  status: typeof contentStatusSchema;
  /** Who created the item: an author id. Role rules check ownership against it. */
  ownerId: z.ZodString;
  /** Set while scheduled: when the runner should publish it. */
  scheduledFor: OptionalTimestamp;
  /** Set on first publish and kept through unpublish, so a republish keeps its date. */
  publishedAt: OptionalTimestamp;
  createdAt: z.ZodISODateTime;
  updatedAt: z.ZodISODateTime;
};

/** Fields every article and page carries for the workflow and auditing. */
const workflowFields: WorkflowShape = {
  status: contentStatusSchema,
  ownerId: idSchema,
  scheduledFor: timestampSchema.optional(),
  publishedAt: timestampSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
};

export const articleSchema: z.ZodObject<
  {
    id: z.ZodString;
    slug: z.ZodString;
    title: z.ZodString;
    excerpt: OptionalString;
    body: typeof bodySchema;
    featuredImage: OptionalImage;
    authorIds: IdArray;
    categoryIds: IdArray;
    tagIds: IdArray;
    seo: OptionalSeo;
  } & WorkflowShape
> = z.object({
  id: idSchema,
  slug: slugSchema,
  title: z.string().min(1).max(300),
  excerpt: z.string().max(1000).optional(),
  body: bodySchema,
  featuredImage: imageSchema.optional(),
  authorIds: termIds(MAX_ARTICLE_AUTHORS, 1),
  categoryIds: termIds(MAX_ARTICLE_CATEGORIES),
  tagIds: termIds(MAX_ARTICLE_TAGS),
  seo: seoSchema.optional(),
  ...workflowFields,
});
export type Article = z.infer<typeof articleSchema>;

/** A standalone page (About, Contact): no date archive, authors or taxonomy. */
export const pageSchema: z.ZodObject<
  {
    id: z.ZodString;
    slug: z.ZodString;
    title: z.ZodString;
    body: typeof bodySchema;
    /** A parent page, for nested paths such as `/about/team`. */
    parentId: OptionalString;
    /** Sort order among siblings, for menus. */
    order: OptionalNumber;
    seo: OptionalSeo;
  } & WorkflowShape
> = z.object({
  id: idSchema,
  slug: slugSchema,
  title: z.string().min(1).max(300),
  body: bodySchema,
  parentId: idSchema.optional(),
  order: z.number().int().optional(),
  seo: seoSchema.optional(),
  ...workflowFields,
});
export type Page = z.infer<typeof pageSchema>;

export const categorySchema: z.ZodObject<{
  id: z.ZodString;
  slug: z.ZodString;
  name: z.ZodString;
  description: OptionalString;
  parentId: OptionalString;
}> = z.object({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  parentId: idSchema.optional(),
});
export type Category = z.infer<typeof categorySchema>;

export const tagSchema: z.ZodObject<{
  id: z.ZodString;
  slug: z.ZodString;
  name: z.ZodString;
  description: OptionalString;
}> = z.object({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
});
export type Tag = z.infer<typeof tagSchema>;

/**
 * A byline. `userId` links it to a sign-in in the host's auth, when the author
 * edits content; guest authors have none.
 */
export const authorSchema: z.ZodObject<{
  id: z.ZodString;
  slug: z.ZodString;
  name: z.ZodString;
  bio: OptionalString;
  avatar: OptionalImage;
  userId: OptionalString;
}> = z.object({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  bio: z.string().max(5000).optional(),
  avatar: imageSchema.optional(),
  userId: z.string().min(1).optional(),
});
export type Author = z.infer<typeof authorSchema>;
