import type { Body, BodyNode } from '@bates-solutions/content-core';
import {
  isMarkActive,
  mergeAttributes,
  type Attribute,
  type Extensions,
  type JSONContent,
  type Node,
} from '@tiptap/core';
import { CodeBlock } from '@tiptap/extension-code-block';
import { Heading, type Level } from '@tiptap/extension-heading';
import { Image } from '@tiptap/extension-image';
import { Link } from '@tiptap/extension-link';
import { Table, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { Placeholder } from '@tiptap/extensions';
import { Plugin } from '@tiptap/pm/state';
import { StarterKit } from '@tiptap/starter-kit';
import type { EmbedProvider } from '../render/blocks/embed.js';
import { imageSrc, linkHref } from '../render/html.js';
import { LANGUAGE, MAX_SPAN, cellSpan, headingLevel } from '../render/nodes.js';
import { DEFAULT_HEADINGS, checkHeadings } from '../render/render.js';
import type { HeadingRange } from '../render/types.js';
import { Figure, Video, embedNode } from './media.js';

export interface ContentExtensionsOptions {
  /**
   * Heading levels the editor offers, the same range you pass `renderBody`.
   * Default h2 to h4. A pasted heading outside it lands on the nearest level.
   */
  headings?: HeadingRange | undefined;
  /** Text shown in an empty editor. */
  placeholder?: string | undefined;
  /**
   * The `figure` block, an image with a caption. Default on. `false` turns it
   * off: nothing can add one, and a stored one is still shown and kept.
   */
  figure?: boolean | undefined;
  /** The `video` block, a self-hosted video file. Default on; `false` as for `figure`. */
  video?: boolean | undefined;
  /**
   * The `embed` block's providers besides YouTube and Vimeo, the same list you
   * pass `renderBody`. Default none added; `false` as for `figure`.
   */
  embeds?: readonly EmbedProvider[] | false | undefined;
  /**
   * Tables: `table`, `tableRow`, `tableHeader` and `tableCell`, with blocks in
   * the cells and merged cells. Default on; `false` as for `figure`.
   */
  tables?: boolean | undefined;
  /**
   * Your own extensions, added after the built-in ones. Give `renderBody` a
   * renderer for each node or mark they add, or it leaves them out.
   */
  extra?: Extensions | undefined;
}

const ALL_LEVELS: readonly Level[] = [1, 2, 3, 4, 5, 6];

/**
 * TipTap's Heading, showing and parsing every level as `renderBody` writes it:
 * a level outside the range moves to the nearest one. TipTap's own parses only
 * the levels it offers, so a pasted `<h1>` would turn into a paragraph, and
 * shows a stored level outside them as the lowest.
 */
function clampedHeading(range: HeadingRange) {
  const levels = ALL_LEVELS.filter((level) => level >= range.min && level <= range.max);
  return Heading.extend({
    parseHTML() {
      return ALL_LEVELS.map((level) => ({
        tag: `h${String(level)}`,
        attrs: { level: headingLevel(level, range) },
      }));
    },
    renderHTML({ node, HTMLAttributes }) {
      return [
        `h${String(headingLevel(node.attrs['level'], range))}`,
        mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
        0,
      ];
    },
  }).configure({ levels });
}

/**
 * A block that nothing can add: no paste rule, no insert commands and no
 * keyboard shortcuts (a table's Tab would call a command that is gone).
 * It stays in the schema, because TipTap throws away a whole document holding
 * a node it doesn't know, so a stored block of it is still shown and saved.
 */
function switchedOff(block: Node): Node {
  return block.extend({
    parseHTML: () => [],
    addCommands: () => ({}),
    addKeyboardShortcuts: () => ({}),
  });
}

/** A pasted `colspan` or `rowspan`, as a whole number from 1 to `MAX_SPAN`, the renderer's cap. */
function pastedSpan(element: HTMLElement, name: string): number {
  const value = Number.parseInt(element.getAttribute(name) ?? '', 10);
  return Number.isSafeInteger(value) && value > 1 ? Math.min(value, MAX_SPAN) : 1;
}

/**
 * A table cell or header as `renderBody` writes it: TipTap's, with pasted
 * spans capped as the renderer caps them, and the `align` attribute kept in
 * the schema, so a stored body holding one still opens, but never read from a
 * paste or shown. The renderer writes no inline styles, and TipTap shows
 * alignment as one.
 */
function plainCell<T extends typeof TableCell | typeof TableHeader>(cell: T): T {
  return cell.extend({
    addAttributes() {
      const parent: Record<string, Attribute> = this.parent?.() ?? {};
      return {
        ...parent,
        // Resizing is off and the renderer writes no widths, so a pasted one isn't kept.
        colwidth: { ...parent['colwidth'], parseHTML: () => null },
        colspan: {
          default: 1,
          parseHTML: (element: HTMLElement) => pastedSpan(element, 'colspan'),
        },
        rowspan: {
          default: 1,
          parseHTML: (element: HTMLElement) => pastedSpan(element, 'rowspan'),
        },
        align: { default: null, parseHTML: () => null, renderHTML: () => ({}) },
      };
    },
  }) as T;
}

/** The table nodes, from the table down to its cells. */
const TABLE_NODES: readonly Node[] = [
  Table.configure({ resizable: false }),
  TableRow,
  plainCell(TableHeader),
  plainCell(TableCell),
];

/** A URL scheme, as in `https:` or `javascript:`. */
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Whether a URL found in typed or pasted text makes a link `renderBody` keeps.
 * TipTap checks the text as typed (`example.com`, `user@example.com`) but
 * stores the link with a scheme added (`https://example.com`,
 * `mailto:user@example.com`), so text with no scheme is checked as an https
 * URL; the renderer takes both forms. Text that names a scheme is checked as it
 * is, so `ftp://` text stays text.
 */
function foundLink(text: string): boolean {
  if (linkHref(text) !== undefined) return true;
  if (SCHEME.test(text) || !/^[a-z0-9]/i.test(text)) return false;
  return linkHref(`https://${text}`) !== undefined;
}

/**
 * TipTap's Link, keeping only what `renderBody` writes. A pasted `<a>`,
 * `setLink` and `toggleLink` take the renderer's URL rule (`linkHref`) as it
 * is, and a stored link it would drop shows with no `href`. Only `href`,
 * `target` and `rel` are stored, so a pasted `title` or `class` is left out.
 */
const CheckedLink = Link.extend({
  addAttributes() {
    return {
      href: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('href'),
      },
      target: { default: null },
      rel: { default: null },
    };
  },
  parseHTML() {
    return [
      {
        tag: 'a[href]',
        getAttrs: (element: HTMLElement) =>
          linkHref(element.getAttribute('href')) === undefined ? false : null,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'a',
      mergeAttributes(this.options.HTMLAttributes, {
        ...HTMLAttributes,
        href: linkHref(HTMLAttributes['href']) ?? '',
      }),
      0,
    ];
  },
  addCommands() {
    const parent = this.parent?.();
    return {
      ...parent,
      setLink: (attributes) => (props) =>
        linkHref(attributes.href) !== undefined && (parent?.setLink?.(attributes)(props) ?? false),
      toggleLink: (attributes) => (props) =>
        (attributes?.href === undefined
          ? isMarkActive(props.state, this.type)
          : linkHref(attributes.href) !== undefined) &&
        (parent?.toggleLink?.(attributes)(props) ?? false),
    };
  },
});

/** A code block language in the form `renderBody` writes, or null. */
function codeLanguage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const language = value.toLowerCase();
  return LANGUAGE.test(language) ? language : null;
}

/**
 * TipTap's CodeBlock, storing a language only in the form `renderBody` writes:
 * lower case, as in `language-typescript`, and dropped when the renderer would
 * drop it. Pasted HTML is read that way, and any other change that stores one
 * (a paste from VS Code, `setCodeBlock`) is corrected in the same transaction.
 * A stored language the renderer drops shows with no class.
 */
const CheckedCodeBlock = CodeBlock.extend({
  addAttributes() {
    return {
      language: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const names = (element.firstElementChild?.getAttribute('class') ?? '').split(/\s+/);
          const name = names.find((n) => n.startsWith('language-'));
          return codeLanguage(name?.slice('language-'.length));
        },
        rendered: false,
      },
    };
  },
  renderHTML({ node, HTMLAttributes }) {
    const language: unknown = node.attrs['language'];
    return [
      'pre',
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      [
        'code',
        {
          class:
            typeof language === 'string' && LANGUAGE.test(language) ? `language-${language}` : null,
        },
        0,
      ],
    ];
  },
  addProseMirrorPlugins() {
    const name = this.name;
    const normalise = new Plugin({
      appendTransaction(transactions, _old, state) {
        if (!transactions.some((transaction) => transaction.docChanged)) return null;
        const tr = state.tr;
        state.doc.descendants((node, pos) => {
          if (node.type.name !== name) return true;
          const language = codeLanguage(node.attrs['language']);
          if (language !== node.attrs['language']) {
            tr.setNodeMarkup(pos, undefined, { ...node.attrs, language });
          }
          return false;
        });
        return tr.docChanged ? tr : null;
      },
    });
    return [...(this.parent?.() ?? []), normalise];
  },
});

/**
 * TipTap's Image, taking only URLs `renderBody` keeps (absolute http or https):
 * a pasted image with a relative or data URL is left out, and `setImage` with
 * one does nothing.
 */
const CheckedImage = Image.extend({
  parseHTML() {
    return [
      {
        tag: 'img[src]',
        getAttrs: (element: HTMLElement) =>
          imageSrc(element.getAttribute('src')) === undefined ? false : null,
      },
    ];
  },
  addCommands() {
    return {
      setImage:
        (attributes) =>
        ({ commands }) =>
          imageSrc(attributes.src) !== undefined &&
          commands.insertContent({ type: this.name, attrs: attributes }),
    };
  },
});

/**
 * The TipTap extensions for a content body: the node and mark types
 * `renderBody` writes and nothing else. StarterKit (paragraphs, headings,
 * lists, quotes, code blocks, rules, line breaks, bold, italic, strike,
 * underline, code and links, plus undo and the editing helpers), Image, and
 * the media blocks: `figure`, `video` and `embed`, each with an insert command
 * (`setFigure`, `setVideo`, `setEmbed`, `setEmbedFromUrl`), and tables, with
 * TipTap's table commands (`insertTable`, `addRowAfter`, `mergeCells` and the
 * rest). Column resizing is off: the renderer writes no widths.
 *
 * Links follow the renderer's URL rule (`linkHref`): the editor refuses one
 * `renderBody` would drop. They don't open on click while editing, typed URLs
 * become links (`example.com` as `https://example.com`, an email address as a
 * `mailto:` link), and a new link stores no `target` or `rel`, so it opens in
 * the same tab; `renderBody` adds `rel="noopener noreferrer"` to external
 * links. Images take absolute URLs only, never pasted base64 data.
 *
 * Framework-neutral: pass the result to `new Editor()`, `useEditor()` in
 * `@tiptap/react`, or your Angular wrapper.
 */
export function contentExtensions(options: ContentExtensionsOptions = {}): Extensions {
  const headings = checkHeadings(options.headings ?? DEFAULT_HEADINGS);
  const extensions: Extensions = [
    StarterKit.configure({ heading: false, link: false, codeBlock: false }),
    clampedHeading(headings),
    CheckedLink.configure({
      openOnClick: false,
      autolink: true,
      linkOnPaste: true,
      defaultProtocol: 'https',
      protocols: ['mailto', 'tel'],
      isAllowedUri: foundLink,
      shouldAutoLink: foundLink,
      HTMLAttributes: { target: null, rel: null, class: null },
    }),
    CheckedCodeBlock,
    CheckedImage.configure({ inline: false, allowBase64: false }),
  ];
  extensions.push(
    options.figure === false ? switchedOff(Figure) : Figure,
    options.video === false ? switchedOff(Video) : Video,
    options.embeds === false ? switchedOff(embedNode([], false)) : embedNode(options.embeds),
    // Every table node, not only the table: a pasted bare <tr> or <td> would otherwise wrap itself in one.
    ...TABLE_NODES.map((table) => (options.tables === false ? switchedOff(table) : table))
  );
  if (options.placeholder !== undefined) {
    extensions.push(Placeholder.configure({ placeholder: options.placeholder }));
  }
  return [...extensions, ...(options.extra ?? [])];
}

const CELLS = new Set(['tableCell', 'tableHeader']);

/**
 * The node with every table cell's `colspan` and `rowspan` as the renderer
 * writes them (a whole number from 1 to `MAX_SPAN`) and no `colwidth`, or the
 * same node when none needs changing.
 */
function cappedSpans(node: BodyNode): BodyNode {
  let attrs = node.attrs;
  if (attrs !== undefined && CELLS.has(node.type)) {
    const capped: Record<string, unknown> = { ...attrs };
    for (const name of ['colspan', 'rowspan']) {
      if (name in capped) capped[name] = cellSpan(capped[name]) ?? 1;
    }
    // The renderer writes no widths, so the editor shows none either.
    if (capped['colwidth'] != null) capped['colwidth'] = null;
    if (['colspan', 'rowspan', 'colwidth'].some((name) => capped[name] !== node.attrs?.[name])) {
      attrs = capped;
    }
  }
  let content = node.content;
  if (content !== undefined) {
    const children = content.map(cappedSpans);
    if (children.some((child, i) => child !== content?.[i])) content = children;
  }
  return attrs === node.attrs && content === node.content ? node : { ...node, attrs, content };
}

/**
 * A stored body as TipTap's `JSONContent`, for `new Editor({ content })` and
 * `setContent`. It is the same object, unless a table cell spans more than
 * `MAX_SPAN` columns or rows, stores a span the renderer drops, or stores a
 * column width: then a copy with those spans as the renderer writes them and
 * no widths, so the editor shows what the page will, and a huge span can't
 * make it build a huge table. Otherwise the
 * types differ only in how strictly they treat optional properties.
 */
export function editorContent(body: Body): JSONContent {
  return cappedSpans(body) as JSONContent;
}
