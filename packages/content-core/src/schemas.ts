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

/** A JSON value, as stored in an item's `fields`. */
export type Json = null | boolean | number | string | Json[] | JsonObject;

/**
 * A JSON object. A property may be `undefined`, as an optional key in a host's
 * own type is; the store leaves such keys out when it writes.
 */
export interface JsonObject {
  [key: string]: Json | undefined;
}

/**
 * A site's own data on an article or page: a recipe, linked products, extra
 * images. Its shape is the host's, checked by the schema the host gives the
 * store; this package checks only that it is JSON within the size and depth caps.
 */
export type Fields = JsonObject;

/** Largest `fields` value, in bytes of its JSON. Items are capped at 400 KB with their body. */
export const MAX_FIELDS_BYTES: number = 32 * 1024;

/**
 * Deepest nesting of objects and arrays in `fields`. DynamoDB stores at most
 * 32 levels of maps and lists, and `fields` is itself one of them.
 */
export const MAX_FIELDS_DEPTH: number = 31;

/**
 * Smallest non-zero size of a number in `fields`. DynamoDB refuses anything
 * closer to zero, and the document client refuses integers past
 * `Number.MAX_SAFE_INTEGER` unless told to wrap them, so both bounds are checked
 * here rather than failing the write.
 */
export const MIN_FIELDS_NUMBER: number = 1e-130;

interface FieldsProblem {
  path: PropertyKey[];
  message: string;
}

function isPlainObject(value: object): boolean {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A string's length in UTF-8 bytes, as DynamoDB counts it. Written out because
 * this package runs anywhere, and not every runtime it targets types
 * `TextEncoder`. JSON.stringify escapes lone surrogates, so pairs are all
 * that reach here.
 */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Why DynamoDB would not store a number as written, or undefined when it would. */
function numberProblem(value: number): string | undefined {
  if (!Number.isFinite(value)) return 'Numbers must be finite';
  const size = Math.abs(value);
  if (size > Number.MAX_SAFE_INTEGER) {
    return `Numbers must be no larger than ${String(Number.MAX_SAFE_INTEGER)}`;
  }
  if (size !== 0 && size < MIN_FIELDS_NUMBER) {
    return `Numbers must be 0 or at least ${String(MIN_FIELDS_NUMBER)} in size`;
  }
  return undefined;
}

/**
 * What is wrong with a `fields` value, or undefined when it is a JSON object
 * within the caps. Walks without recursion, so a hostile value fails
 * validation instead of overflowing the stack, and measures the size only
 * once the depth is known to be safe for `JSON.stringify`.
 */
function fieldsProblem(value: unknown): FieldsProblem | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !isPlainObject(value)
  ) {
    return { path: [], message: 'Fields must be a JSON object' };
  }
  const stack: [unknown, PropertyKey[]][] = [[value, []]];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [node, path] = next;
    if (node === null || typeof node === 'string' || typeof node === 'boolean') continue;
    if (typeof node === 'number') {
      const problem = numberProblem(node);
      if (problem === undefined) continue;
      return { path, message: problem };
    }
    if (typeof node !== 'object') return { path, message: 'Must be a JSON value' };
    if (path.length >= MAX_FIELDS_DEPTH) {
      return { path, message: `Fields are nested deeper than ${String(MAX_FIELDS_DEPTH)} levels` };
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        // A hole or undefined has no JSON form: JSON.stringify would write null.
        if (node[i] === undefined) return { path: [...path, i], message: 'Must be a JSON value' };
        stack.push([node[i], [...path, i]]);
      }
      continue;
    }
    if (!isPlainObject(node)) return { path, message: 'Must be a JSON value' };
    for (const [key, child] of Object.entries(node)) {
      // DynamoDB refuses an empty attribute name, at any depth.
      if (key === '') return { path: [...path, key], message: 'Keys must not be empty' };
      // The AWS SDK reads a value's type from `value.constructor`, so this key
      // makes it throw or store something else; `__proto__` is refused with it.
      if (key === 'constructor' || key === '__proto__') {
        return { path: [...path, key], message: `The key ${key} is not allowed` };
      }
      if (child !== undefined) stack.push([child, [...path, key]]);
    }
  }
  if (utf8Length(JSON.stringify(value)) > MAX_FIELDS_BYTES) {
    return { path: [], message: `Fields are larger than ${String(MAX_FIELDS_BYTES)} bytes` };
  }
  return undefined;
}

/**
 * An item's `fields`: a JSON object of at most {@link MAX_FIELDS_BYTES}, nested
 * no deeper than {@link MAX_FIELDS_DEPTH}. Issues carry the path inside it.
 */
export const fieldsSchema: z.ZodCustom<Fields, Fields> = z.custom<Fields>().check((ctx) => {
  const problem = fieldsProblem(ctx.value);
  if (problem !== undefined) {
    ctx.issues.push({
      code: 'custom',
      message: problem.message,
      path: problem.path,
      input: ctx.value,
    });
  }
});

/** Only web URLs: an image URL ends up in `src` and `og:image`, so no `javascript:` or `data:`. */
const webUrlSchema = z.url({ protocol: /^https?$/ });

/**
 * An absolute https URL that leaves the site: a link article's `externalUrl`
 * or an SEO canonical override. https only, since readers and search engines
 * are sent there. zod accepts `https:host` and `https:/path` for a custom
 * protocol rule, which a browser reads as paths on the site, so `https://` is
 * checked too.
 */
const httpsUrlSchema = z
  .url({ protocol: /^https$/, abort: true })
  .max(2000)
  .regex(/^https:\/\//i, { error: 'Must start with https://' });

type OptionalString = z.ZodOptional<z.ZodString>;
type OptionalUrl = z.ZodOptional<z.ZodURL>;
type OptionalNumber = z.ZodOptional<z.ZodNumber>;
type OptionalImage = z.ZodOptional<typeof imageSchema>;
type OptionalSeo = z.ZodOptional<typeof seoSchema>;
type OptionalTimestamp = z.ZodOptional<z.ZodISODateTime>;
type OptionalFields = z.ZodOptional<typeof fieldsSchema>;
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

/**
 * Per-item overrides for the page title, meta description, social image and
 * canonical URL. `canonical` is for a copy whose original lives elsewhere,
 * such as a syndicated post: an absolute https URL with no fragment, on this
 * site or another, with spaces, quotes, `<`, `>`, `\` and the like
 * percent-encoded.
 * A link article (`externalUrl`) has no page, so its `canonical` is unused.
 */
export const seoSchema: z.ZodObject<{
  title: OptionalString;
  description: OptionalString;
  image: OptionalImage;
  noindex: z.ZodOptional<z.ZodBoolean>;
  canonical: OptionalUrl;
}> = z.object({
  title: z.string().max(200).optional(),
  description: z.string().max(500).optional(),
  image: imageSchema.optional(),
  noindex: z.boolean().optional(),
  canonical: httpsUrlSchema
    .regex(/^[^\s"<>\\^`{|}#]*$/, {
      error: 'Must have no fragment and no space or other character a URL must encode',
    })
    .optional(),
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
    /**
     * Set when the article is only a link to an outside article, such as a
     * press mention: it shows in lists but has no page. See {@link hasPage}.
     */
    externalUrl: OptionalUrl;
    /** The site's own data, checked by the schema the host gives the store. */
    fields: OptionalFields;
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
  externalUrl: httpsUrlSchema.optional(),
  fields: fieldsSchema.optional(),
  ...workflowFields,
});
/**
 * An article. `F` is the type of the host's `fields`, from the schema it gives
 * the store; an `Article<F>` is still an `Article`, so it passes to anything
 * that takes one.
 */
export type Article<F extends Fields = Fields> = Omit<z.infer<typeof articleSchema>, 'fields'> & {
  /** The site's own data, checked by the schema the host gives the store. */
  fields?: F | undefined;
};

/**
 * True when an article or page has a page of its own. A link article (one with
 * `externalUrl`) has none: it shows in lists, links out, and is left out of
 * sitemaps and feeds. Its body is not rendered, so it may be an empty doc.
 * Pages always have one. Pass the item, not a `{ kind, item }` wrapper.
 */
export function hasPage(item: {
  status: ContentStatus;
  externalUrl?: string | undefined;
}): boolean {
  return item.externalUrl === undefined;
}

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
    /** The site's own data, checked by the schema the host gives the store. */
    fields: OptionalFields;
  } & WorkflowShape
> = z.object({
  id: idSchema,
  slug: slugSchema,
  title: z.string().min(1).max(300),
  body: bodySchema,
  parentId: idSchema.optional(),
  order: z.number().int().optional(),
  seo: seoSchema.optional(),
  fields: fieldsSchema.optional(),
  ...workflowFields,
});
/** A page. `F` is the type of the host's `fields`, as for {@link Article}. */
export type Page<F extends Fields = Fields> = Omit<z.infer<typeof pageSchema>, 'fields'> & {
  /** The site's own data, checked by the schema the host gives the store. */
  fields?: F | undefined;
};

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
