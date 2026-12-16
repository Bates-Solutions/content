import { dimension, imageSrc } from '../html.js';
import { attributeRecord, plainText, type BlockElement } from './element.js';

/** A `figure` node's attributes, in the form the editor stores them. */
export interface FigureAttributes {
  /** Absolute http or https image URL. */
  src: string;
  /** Alternative text. An empty string marks a decorative image. */
  alt: string | null;
  width: number | null;
  height: number | null;
  /** Plain text shown under the image, its whitespace collapsed. */
  caption: string | null;
}

/**
 * The attributes in stored form, or undefined when the figure can't be shown:
 * its `src` is not an absolute http or https URL. Values that are wrong but
 * optional are dropped: a bad width becomes null, a blank caption null. A
 * caption's whitespace is collapsed, so a pasted one stores as it shows.
 */
export function figureAttributes(value: unknown): FigureAttributes | undefined {
  const attrs = attributeRecord(value);
  const src = imageSrc(attrs['src']);
  if (src === undefined) return undefined;
  const alt = attrs['alt'];
  return {
    src,
    alt: typeof alt === 'string' ? alt : null,
    width: dimension(attrs['width']) ?? null,
    height: dimension(attrs['height']) ?? null,
    caption: plainText(attrs['caption']),
  };
}

/** `<figure><img><figcaption>`, the caption only when there is one. */
export function figureElement(
  attrs: FigureAttributes,
  loading: 'lazy' | 'eager' | 'auto'
): BlockElement {
  const img: BlockElement = {
    tag: 'img',
    attributes: {
      src: attrs.src,
      alt: attrs.alt ?? undefined,
      width: attrs.width ?? undefined,
      height: attrs.height ?? undefined,
      loading: loading === 'auto' ? undefined : loading,
    },
  };
  const caption: BlockElement[] =
    attrs.caption === null
      ? []
      : [{ tag: 'figcaption', attributes: {}, children: [attrs.caption] }];
  return { tag: 'figure', attributes: {}, children: [img, ...caption] };
}
