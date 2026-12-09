import { z } from 'zod';
import { MAX_SLUG_LENGTH, isValidSlug } from './slug.js';

/** Statuses an article or page moves through. See `workflow.ts` for the moves. */
export const CONTENT_STATUSES = [
  'draft',
  'in_review',
  'scheduled',
  'published',
  'archived',
] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export const contentStatusSchema = z.enum(CONTENT_STATUSES);

/** An id the host assigns (a ULID or UUID); the library only needs it non-empty. */
export const idSchema = z.string().min(1).max(128);

/** ISO 8601 timestamp with an offset, as stored and compared. */
export const timestampSchema = z.iso.datetime({ offset: true });

export const slugSchema = z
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

/**
 * A whole stored body: a `doc` node at the root, nested no deeper than
 * {@link MAX_BODY_DEPTH}. The depth is checked first, without recursion, so a
 * hostile body fails validation instead of throwing.
 */
export const bodySchema = z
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

export const imageSchema = z.object({
  url: webUrlSchema,
  alt: z.string().max(500),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type Image = z.infer<typeof imageSchema>;

/** Per-item overrides for the page title, meta description and social image. */
export const seoSchema = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  image: imageSchema.optional(),
  noindex: z.boolean().optional(),
});
export type Seo = z.infer<typeof seoSchema>;

/** Fields every article and page carries for the workflow and auditing. */
const workflowFields = {
  status: contentStatusSchema,
  /** Who created the item: an author id. Role rules check ownership against it. */
  ownerId: idSchema,
  /** Set while scheduled: when the runner should publish it. */
  scheduledFor: timestampSchema.optional(),
  /** Set on first publish and kept through unpublish, so a republish keeps its date. */
  publishedAt: timestampSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
};

export const articleSchema = z.object({
  id: idSchema,
  slug: slugSchema,
  title: z.string().min(1).max(300),
  excerpt: z.string().max(1000).optional(),
  body: bodySchema,
  featuredImage: imageSchema.optional(),
  authorIds: z.array(idSchema).min(1),
  categoryIds: z.array(idSchema),
  tagIds: z.array(idSchema),
  seo: seoSchema.optional(),
  ...workflowFields,
});
export type Article = z.infer<typeof articleSchema>;

/** A standalone page (About, Contact): no date archive, authors or taxonomy. */
export const pageSchema = z.object({
  id: idSchema,
  slug: slugSchema,
  title: z.string().min(1).max(300),
  body: bodySchema,
  /** A parent page, for nested paths such as `/about/team`. */
  parentId: idSchema.optional(),
  /** Sort order among siblings, for menus. */
  order: z.number().int().optional(),
  seo: seoSchema.optional(),
  ...workflowFields,
});
export type Page = z.infer<typeof pageSchema>;

export const categorySchema = z.object({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  parentId: idSchema.optional(),
});
export type Category = z.infer<typeof categorySchema>;

export const tagSchema = z.object({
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
export const authorSchema = z.object({
  id: idSchema,
  slug: slugSchema,
  name: z.string().min(1).max(200),
  bio: z.string().max(5000).optional(),
  avatar: imageSchema.optional(),
  userId: z.string().min(1).optional(),
});
export type Author = z.infer<typeof authorSchema>;
