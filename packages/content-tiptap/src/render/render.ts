import { bodySchema, type Body, type BodyNode } from '@bates-solutions/content-core';
import { embedProviders } from './blocks/embed.js';
import { BUILT_IN_MARKS, MARK_RANK } from './marks.js';
import { BUILT_IN_NODES, type NodeContext } from './nodes.js';
import type { BodyMark, HeadingRange, MarkRenderer, NodeRenderer, RenderOptions } from './types.js';

/** The body of a new item: one empty paragraph, as TipTap starts. Frozen: copy it to change it. */
export const EMPTY_BODY: Body = Object.freeze({
  type: 'doc',
  content: Object.freeze([Object.freeze({ type: 'paragraph' })]) as Body['content'],
});

/** Default heading levels: h2 to h4, since the page title is the h1. */
export const DEFAULT_HEADINGS: Readonly<HeadingRange> = Object.freeze({ min: 2, max: 4 });

/**
 * A body checked against content-core's `bodySchema`, typed, or a `TypeError`
 * naming where it fails. Run the editor's `getJSON()` output through it before
 * you save, and any body that arrives at your API.
 */
export function parseBody(body: unknown): Body {
  const result = bodySchema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
    throw new TypeError(`Invalid body${where}: ${issue?.message ?? 'not a document'}`);
  }
  return result.data;
}

/** The range, or a `RangeError` when it is not levels 1 to 6 with min <= max. */
export function checkHeadings(range: HeadingRange): HeadingRange {
  const { min, max } = range;
  const level = (n: number): boolean => Number.isInteger(n) && n >= 1 && n <= 6;
  if (!level(min) || !level(max) || min > max) {
    throw new RangeError(
      `headings must be levels 1 to 6 with min <= max, got ${String(min)} to ${String(max)}`
    );
  }
  return range;
}

const LOADING = new Set(['lazy', 'eager', 'auto']);

function checkLoading(value: string): NonNullable<RenderOptions['imageLoading']> {
  if (!LOADING.has(value)) {
    throw new RangeError(`imageLoading must be lazy, eager or auto, got ${value}`);
  }
  return value as NonNullable<RenderOptions['imageLoading']>;
}

/** An own property of a host's renderer map: never one inherited from Object.prototype. */
function own<T>(map: Readonly<Record<string, T>> | undefined, type: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, type) ? map[type] : undefined;
}

/**
 * Deepest nesting compared in mark attributes. Real attributes are flat; the
 * body's depth limit covers `content` only, so this stops a crafted attribute
 * from overflowing the stack. Values nested deeper count as different, which at
 * worst writes two elements where one would do.
 */
const MAX_ATTRIBUTE_DEPTH = 16;

/** True when two JSON-like values are the same, key order ignored. */
function sameValue(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= MAX_ATTRIBUTE_DEPTH) return false;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) return false;
  return aKeys.every(
    (key) =>
      Object.hasOwn(b, key) &&
      sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key], depth + 1)
  );
}

function sameMark(a: BodyMark | undefined, b: BodyMark): boolean {
  return a?.type === b.type && sameValue(a.attrs ?? {}, b.attrs ?? {});
}

interface Inline {
  node: BodyNode;
  marks: BodyMark[];
}

class Renderer {
  readonly #options: RenderOptions;
  readonly #context: Omit<NodeContext, 'children'>;

  constructor(options: RenderOptions) {
    this.#options = options;
    this.#context = {
      headings: checkHeadings(options.headings ?? DEFAULT_HEADINGS),
      imageLoading: checkLoading(options.imageLoading ?? 'lazy'),
      embeds: embedProviders(options.embeds),
    };
  }

  /** One node, without its marks: the parent applies those. */
  node(node: BodyNode): string {
    const children = (): string => this.children(node);
    const host: NodeRenderer | undefined = own(this.#options.nodes, node.type);
    if (host !== undefined) return host(node, children);
    const builtIn = BUILT_IN_NODES.get(node.type);
    if (builtIn !== undefined) return builtIn(node, { ...this.#context, children });
    this.#options.onUnknown?.({ kind: 'node', type: node.type });
    return '';
  }

  /** A node's content, with each run of children that share a mark wrapped in it once. */
  children(node: BodyNode): string {
    const items = (node.content ?? []).map((child) => ({ node: child, marks: this.#marks(child) }));
    return this.#run(items, 0);
  }

  /**
   * The marks a node keeps, outermost first: known types only, each type once,
   * built-in marks in TipTap's order and your own after them.
   */
  #marks(node: BodyNode): BodyMark[] {
    const kept: BodyMark[] = [];
    for (const mark of node.marks ?? []) {
      const known = own(this.#options.marks, mark.type) ?? BUILT_IN_MARKS.get(mark.type);
      if (known === undefined) {
        this.#options.onUnknown?.({ kind: 'mark', type: mark.type });
      } else if (!kept.some((k) => k.type === mark.type)) {
        kept.push(mark);
      }
    }
    const rank = (mark: BodyMark): number => MARK_RANK.get(mark.type) ?? MARK_RANK.size;
    return kept.sort((a, b) => rank(a) - rank(b));
  }

  /**
   * Renders `items` from mark `depth` in: consecutive items that share the mark
   * at `depth` are wrapped in it together, as ProseMirror's serializer does, so
   * `**a *b***` is `<strong>a<em>b</em></strong>`.
   */
  #run(items: Inline[], depth: number): string {
    let out = '';
    for (let i = 0; i < items.length;) {
      const item = items[i];
      if (item === undefined) break;
      const mark = item.marks[depth];
      if (mark === undefined) {
        out += this.node(item.node);
        i += 1;
        continue;
      }
      let end = i + 1;
      while (end < items.length && sameMark(items[end]?.marks[depth], mark)) end += 1;
      // A run whose nodes were all left out leaves no empty element behind.
      const content = this.#run(items.slice(i, end), depth + 1);
      if (content !== '') out += this.#mark(mark, content);
      i = end;
    }
    return out;
  }

  #mark(mark: BodyMark, content: string): string {
    const host: MarkRenderer | undefined = own(this.#options.marks, mark.type);
    if (host !== undefined) return host(mark, content);
    return BUILT_IN_MARKS.get(mark.type)?.(mark, content) ?? content;
  }
}

/**
 * Renders a stored body to HTML. Only the built-in node and mark types (TipTap's
 * StarterKit set plus images and the media blocks, without tables) and the ones
 * you pass renderers for are written; anything else is left out. Every text and
 * attribute value is escaped, and link and image URLs are checked (see
 * `linkHref` and `imageSrc`). An embed's iframe URL is built by its provider,
 * never taken from the body.
 *
 * Throws a `TypeError` when `body` does not match content-core's body schema,
 * and a `RangeError` for a bad `headings` range or embed provider name.
 */
export function renderBody(body: Body, options: RenderOptions = {}): string {
  const doc = parseBody(body);
  return new Renderer(options).children(doc);
}
