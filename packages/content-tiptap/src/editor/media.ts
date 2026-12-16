import type { CommandProps, Node, RawCommands } from '@tiptap/core';
import {
  embedAttributes,
  embedElement,
  embedProviders,
  matchEmbed,
  type EmbedProvider,
} from '../render/blocks/embed.js';
import { figureAttributes, figureElement } from '../render/blocks/figure.js';
import { videoAttributes, videoElement } from '../render/blocks/video.js';
import { httpsUrl } from '../render/html.js';
import { blockNode } from './block.js';

/** What `setFigure` takes. Only `src` is required. */
export interface FigureInput {
  src: string;
  alt?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  caption?: string | null | undefined;
}

/** What `setVideo` takes. Only `src` is required; `autoplay` needs `muted`. */
export interface VideoInput {
  src: string;
  poster?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
  muted?: boolean | undefined;
  loop?: boolean | undefined;
  playsinline?: boolean | undefined;
  autoplay?: boolean | undefined;
}

/** What `setEmbed` takes: a provider and id, as `embedFromUrl` returns them. */
export interface EmbedInput {
  provider: string;
  id: string;
  title?: string | null | undefined;
  width?: number | null | undefined;
  height?: number | null | undefined;
}

/**
 * The media blocks' insert commands. JSR packages can't add to TipTap's
 * command types themselves, so add them in your app to type
 * `editor.commands.setFigure` and the rest:
 *
 * ```ts
 * import type { MediaCommands } from '@bates-solutions/content-tiptap';
 *
 * declare module '@tiptap/core' {
 *   interface Commands<ReturnType> {
 *     contentMedia: MediaCommands<ReturnType>;
 *   }
 * }
 * ```
 */
export interface MediaCommands<ReturnType> {
  /** Inserts a figure. Does nothing when `src` is not an absolute http or https URL. */
  setFigure: (attributes: FigureInput) => ReturnType;
  /** Inserts a video. Does nothing when `src` is not an absolute https URL. */
  setVideo: (attributes: VideoInput) => ReturnType;
  /** Inserts an embed. Does nothing for an unknown provider or an id it refuses. */
  setEmbed: (attributes: EmbedInput) => ReturnType;
  /** Inserts an embed for a pasted video URL. Does nothing when no provider takes it. */
  setEmbedFromUrl: (url: string, attributes?: Omit<EmbedInput, 'provider' | 'id'>) => ReturnType;
}

/** One command: what TipTap runs with the editor's state. */
type Run = (props: CommandProps) => boolean;

/** Inserts a block whose attributes passed its validator, or does nothing. */
function insert(type: string, attrs: object | undefined): Run {
  return ({ commands }) =>
    attrs !== undefined && commands.insertContent({ type, attrs: { ...attrs } });
}

/**
 * The commands in the shape `addCommands` returns. Typed here against
 * MediaCommands, so the package type-checks without the app's augmentation.
 */
function mediaCommands(commands: Partial<MediaCommands<Run>>): Partial<RawCommands> {
  return commands as unknown as Partial<RawCommands>;
}

/** `Node.TEXT_NODE`, spelled out because TipTap's `Node` shadows the DOM's. */
const TEXT_NODE = 3;

/**
 * True for a figure in the shape the renderer writes: one image and at most one
 * caption, nothing else, not even loose text. Any other figure, a gallery or
 * one holding text, is read as its parts, so no image or text is lost. The
 * caption is plain text: a link or formatting in it keeps only its text.
 */
function simpleFigure(element: HTMLElement): boolean {
  const looseText = [...element.childNodes].some(
    (child) => child.nodeType === TEXT_NODE && (child.textContent ?? '').trim() !== ''
  );
  if (looseText) return false;
  const tags = [...element.children].map((child) => child.tagName.toLowerCase());
  const images = tags.filter((tag) => tag === 'img').length;
  const captions = tags.filter((tag) => tag === 'figcaption').length;
  return images === 1 && captions <= 1 && images + captions === tags.length;
}

/** The attribute, or null when the element doesn't have it. */
function attribute(element: Element | null | undefined, name: string): string | null {
  return element?.getAttribute(name) ?? null;
}

/** An image with an optional caption: `<figure><img><figcaption>`. */
export const Figure: Node = blockNode({
  name: 'figure',
  tag: 'figure',
  defaults: { src: null, alt: null, width: null, height: null, caption: null },
  read: (element) => {
    if (!simpleFigure(element)) return {};
    const img = element.querySelector('img');
    return {
      src: attribute(img, 'src'),
      alt: attribute(img, 'alt'),
      width: attribute(img, 'width'),
      height: attribute(img, 'height'),
      caption: element.querySelector('figcaption')?.textContent ?? null,
    };
  },
  clean: figureAttributes,
  render: (attrs) => figureElement(attrs, 'auto'),
}).extend({
  addCommands() {
    return mediaCommands({
      setFigure: (attributes: FigureInput) => insert(this.name, figureAttributes(attributes)),
    });
  },
});

/** A self-hosted video file, played with the browser's own controls. */
export const Video: Node = blockNode({
  name: 'video',
  tag: 'video',
  defaults: {
    src: null,
    poster: null,
    width: null,
    height: null,
    muted: false,
    loop: false,
    playsinline: false,
    autoplay: false,
  },
  read: (element) => ({
    src: attribute(element, 'src') ?? videoSource(element),
    poster: attribute(element, 'poster'),
    width: attribute(element, 'width'),
    height: attribute(element, 'height'),
    muted: element.hasAttribute('muted'),
    loop: element.hasAttribute('loop'),
    playsinline: element.hasAttribute('playsinline'),
    autoplay: element.hasAttribute('autoplay'),
  }),
  clean: videoAttributes,
  render: videoElement,
}).extend({
  addCommands() {
    return mediaCommands({
      setVideo: (attributes: VideoInput) => insert(this.name, videoAttributes(attributes)),
    });
  },
});

/** The first `<source>` with an https URL, or else the first one, which the validator refuses. */
function videoSource(element: HTMLElement): string | null {
  const sources = [...element.querySelectorAll('source[src]')].map((source) =>
    attribute(source, 'src')
  );
  return sources.find((src) => httpsUrl(src) !== undefined) ?? sources[0] ?? null;
}

/** A video player from an allowed provider, in an iframe whose URL the provider builds. */
export function embedNode(extra: readonly EmbedProvider[] = []): Node {
  const providers = embedProviders(extra);
  return blockNode({
    name: 'embed',
    tag: 'iframe[src]',
    defaults: { provider: null, id: null, title: null, width: null, height: null },
    read: (element) => {
      const ref = matchEmbed(attribute(element, 'src'), providers);
      const title = attribute(element, 'title');
      // The renderer writes the provider's title for an embed with none: read it back as none.
      const fallback = ref && (providers.get(ref.provider)?.title ?? ref.provider);
      return {
        ...ref,
        title: title === fallback ? null : title,
        width: attribute(element, 'width'),
        height: attribute(element, 'height'),
      };
    },
    clean: (value) => embedAttributes(value, providers),
    render: (attrs) => embedElement(attrs, providers),
  }).extend({
    addCommands() {
      return mediaCommands({
        setEmbed: (attributes: EmbedInput) =>
          insert(this.name, embedAttributes(attributes, providers)),
        setEmbedFromUrl: (url: string, attributes: Omit<EmbedInput, 'provider' | 'id'> = {}) => {
          const ref = matchEmbed(url, providers);
          return insert(
            this.name,
            ref === undefined ? undefined : embedAttributes({ ...attributes, ...ref }, providers)
          );
        },
      });
    },
  });
}
