import type { Body } from '@bates-solutions/content-core';
import type { Extensions, JSONContent } from '@tiptap/core';
import { Image } from '@tiptap/extension-image';
import { Heading, type Level } from '@tiptap/extension-heading';
import { Placeholder } from '@tiptap/extensions';
import { StarterKit } from '@tiptap/starter-kit';
import { imageSrc, linkHref } from '../render/html.js';
import { DEFAULT_HEADINGS, checkHeadings } from '../render/render.js';
import type { HeadingRange } from '../render/types.js';

export interface ContentExtensionsOptions {
  /**
   * Heading levels the editor offers, the same range you pass `renderBody`.
   * Default h2 to h4. A pasted heading outside it lands on the nearest level.
   */
  headings?: HeadingRange | undefined;
  /** Text shown in an empty editor. */
  placeholder?: string | undefined;
  /**
   * Your own extensions, added after the built-in ones. Give `renderBody` a
   * renderer for each node or mark they add, or it leaves them out.
   */
  extra?: Extensions | undefined;
}

const ALL_LEVELS: readonly Level[] = [1, 2, 3, 4, 5, 6];

/**
 * TipTap's Heading, parsing every `<h1>` to `<h6>` and moving a level outside
 * the range to the nearest one, as `renderBody` does. TipTap's own parses only
 * the levels it offers, so a pasted `<h1>` would turn into a paragraph.
 */
function clampedHeading({ min, max }: HeadingRange) {
  const levels = ALL_LEVELS.filter((level) => level >= min && level <= max);
  return Heading.extend({
    parseHTML() {
      return ALL_LEVELS.map((level) => ({
        tag: `h${String(level)}`,
        attrs: { level: Math.min(max, Math.max(min, level)) },
      }));
    },
  }).configure({ levels });
}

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
 * underline, code and links, plus undo and the editing helpers) and Image.
 *
 * Links follow the renderer's URL rule (`linkHref`): the editor refuses one
 * `renderBody` would drop. They don't open on click while editing, typed URLs
 * become links, and a new link stores no `target` or `rel`, so it opens in the
 * same tab; `renderBody` adds `rel="noopener noreferrer"` to external links.
 * Images take absolute URLs only, never pasted base64 data.
 *
 * Framework-neutral: pass the result to `new Editor()`, `useEditor()` in
 * `@tiptap/react`, or your Angular wrapper.
 */
export function contentExtensions(options: ContentExtensionsOptions = {}): Extensions {
  const headings = checkHeadings(options.headings ?? DEFAULT_HEADINGS);
  const allowed = (url: string): boolean => linkHref(url) !== undefined;
  const extensions: Extensions = [
    StarterKit.configure({
      heading: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        defaultProtocol: 'https',
        protocols: ['mailto', 'tel'],
        isAllowedUri: allowed,
        shouldAutoLink: allowed,
        HTMLAttributes: { target: null, rel: null, class: null },
      },
    }),
    clampedHeading(headings),
    CheckedImage.configure({ inline: false, allowBase64: false }),
  ];
  if (options.placeholder !== undefined) {
    extensions.push(Placeholder.configure({ placeholder: options.placeholder }));
  }
  return [...extensions, ...(options.extra ?? [])];
}

/**
 * A stored body as TipTap's `JSONContent`, for `new Editor({ content })` and
 * `setContent`. It is the same object: the types differ only in how strictly
 * they treat optional properties.
 */
export function editorContent(body: Body): JSONContent {
  return body as JSONContent;
}
