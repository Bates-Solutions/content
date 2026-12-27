import type { BodyNode } from '@bates-solutions/content-core';
import { elementHtml } from './blocks/element.js';
import { embedAttributes, embedElement, type EmbedProviders } from './blocks/embed.js';
import { figureAttributes, figureElement } from './blocks/figure.js';
import { videoAttributes, videoElement } from './blocks/video.js';
import { dimension, escapeHtml, htmlAttributes, imageSrc } from './html.js';
import type { HeadingRange, RenderOptions } from './types.js';

/** What a built-in node renderer gets besides the node. */
export interface NodeContext {
  /** The node's content rendered, marks included. */
  children: () => string;
  headings: HeadingRange;
  imageLoading: NonNullable<RenderOptions['imageLoading']>;
  embeds: EmbedProviders;
}

type BuiltInNode = (node: BodyNode, context: NodeContext) => string;

/** The node's text children joined, escaped, without marks: for code blocks. */
function plainText(node: BodyNode): string {
  let text = '';
  for (const child of node.content ?? []) if (child.type === 'text') text += child.text ?? '';
  return escapeHtml(text);
}

function element(tag: string): BuiltInNode {
  return (_node, { children }) => `<${tag}>${children()}</${tag}>`;
}

export function headingLevel(value: unknown, { min, max }: HeadingRange): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Code block languages: lower case letters, digits and `+ # -`, as in `c++` or `c#`. */
export const LANGUAGE = /^[a-z0-9+#-]{1,32}$/;

/** The most columns or rows one cell spans, so a stored body can't ask for a huge table. */
export const MAX_SPAN = 100;

/** A cell's `colspan` or `rowspan`: a whole number above 1, at most `MAX_SPAN`; otherwise left out. */
export function cellSpan(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 1) return undefined;
  return Math.min(value, MAX_SPAN);
}

/** A table cell or header: only its spans. Its stored width and alignment are not written. */
function cell(tag: 'td' | 'th'): BuiltInNode {
  return (node, { children }) => {
    const attributes = htmlAttributes({
      colspan: cellSpan(node.attrs?.['colspan']),
      rowspan: cellSpan(node.attrs?.['rowspan']),
    });
    return `<${tag}${attributes}>${children()}</${tag}>`;
  };
}

/** List markers HTML's `type` attribute on `<ol>` accepts. */
const LIST_TYPES = new Set(['1', 'a', 'A', 'i', 'I']);

/**
 * The built-in node types, named as TipTap's StarterKit and Image extension
 * name them, with markup to match TipTap's own HTML output, plus the media
 * blocks (`figure`, `video`, `embed`) this package's editor adds and the table
 * nodes. A table is written as TipTap writes it less the `<colgroup>` and the
 * width style: the page's CSS sizes the columns.
 */
export const BUILT_IN_NODES: ReadonlyMap<string, BuiltInNode> = new Map<string, BuiltInNode>([
  ['text', (node) => escapeHtml(node.text ?? '')],
  ['paragraph', element('p')],
  ['blockquote', element('blockquote')],
  ['bulletList', element('ul')],
  ['listItem', element('li')],
  [
    'orderedList',
    (node, { children }) => {
      const start = node.attrs?.['start'];
      const type = node.attrs?.['type'];
      const attributes = htmlAttributes({
        start: Number.isSafeInteger(start) && start !== 1 ? (start as number) : undefined,
        type: typeof type === 'string' && LIST_TYPES.has(type) ? type : undefined,
      });
      return `<ol${attributes}>${children()}</ol>`;
    },
  ],
  [
    'heading',
    (node, { children, headings }) => {
      const tag = `h${String(headingLevel(node.attrs?.['level'], headings))}`;
      return `<${tag}>${children()}</${tag}>`;
    },
  ],
  [
    'codeBlock',
    (node) => {
      const language = node.attrs?.['language'];
      const attributes = htmlAttributes({
        class:
          typeof language === 'string' && LANGUAGE.test(language)
            ? `language-${language}`
            : undefined,
      });
      return `<pre><code${attributes}>${plainText(node)}</code></pre>`;
    },
  ],
  ['horizontalRule', () => '<hr>'],
  ['hardBreak', () => '<br>'],
  ['table', (_node, { children }) => `<table><tbody>${children()}</tbody></table>`],
  ['tableRow', element('tr')],
  ['tableHeader', cell('th')],
  ['tableCell', cell('td')],
  [
    'image',
    (node, { imageLoading }) => {
      const src = imageSrc(node.attrs?.['src']);
      if (src === undefined) return '';
      const alt = node.attrs?.['alt'];
      const title = node.attrs?.['title'];
      const attributes = htmlAttributes({
        src,
        alt: typeof alt === 'string' ? alt : undefined,
        title: typeof title === 'string' ? title : undefined,
        width: dimension(node.attrs?.['width']),
        height: dimension(node.attrs?.['height']),
        loading: imageLoading === 'auto' ? undefined : imageLoading,
      });
      return `<img${attributes}>`;
    },
  ],
  [
    'figure',
    (node, { imageLoading }) => {
      const attrs = figureAttributes(node.attrs);
      return attrs === undefined ? '' : elementHtml(figureElement(attrs, imageLoading));
    },
  ],
  [
    'video',
    (node) => {
      const attrs = videoAttributes(node.attrs);
      return attrs === undefined ? '' : elementHtml(videoElement(attrs));
    },
  ],
  [
    'embed',
    (node, { embeds }) => {
      const attrs = embedAttributes(node.attrs, embeds);
      return attrs === undefined ? '' : elementHtml(embedElement(attrs, embeds));
    },
  ],
]);
