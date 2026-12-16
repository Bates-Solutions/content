import type { BodyNode } from '@bates-solutions/content-core';
import type { EmbedProvider } from './blocks/embed.js';

/** A mark on a stored node: bold, a link and so on. */
export type BodyMark = NonNullable<BodyNode['marks']>[number];

/** A heading level, h1 to h6. */
export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

/** The heading levels the body may use. Levels outside it are moved to the nearest end. */
export interface HeadingRange {
  min: HeadingLevel;
  max: HeadingLevel;
}

/**
 * Renders one node to HTML. `children` renders the node's content, marks
 * included, with the same options. The result is written as is: escape
 * anything taken from the node with `escapeHtml` or `htmlAttributes`.
 */
export type NodeRenderer = (node: BodyNode, children: () => string) => string;

/** Wraps already rendered `content` in one mark. The result is written as is. */
export type MarkRenderer = (mark: BodyMark, content: string) => string;

/** A node or mark type no renderer knows, as passed to `onUnknown`. */
export interface UnknownType {
  kind: 'node' | 'mark';
  type: string;
}

export interface RenderOptions {
  /** Renderers for your own node types, or to replace a built-in one. */
  nodes?: Readonly<Record<string, NodeRenderer>> | undefined;
  /** Renderers for your own mark types, or to replace a built-in one. */
  marks?: Readonly<Record<string, MarkRenderer>> | undefined;
  /**
   * Called for each node or mark of a type nothing renders. The node is left
   * out whole, children included; a mark is left out and its text kept.
   */
  onUnknown?: ((unknown: UnknownType) => void) | undefined;
  /** Heading levels the body may use. Default h2 to h4: the page title is the h1. */
  headings?: HeadingRange | undefined;
  /** The `loading` attribute on images. Default `lazy`; `auto` leaves it out. */
  imageLoading?: 'lazy' | 'eager' | 'auto' | undefined;
  /**
   * Your own embed providers, added to the built-in YouTube and Vimeo. One with
   * a built-in's name replaces it. Pass the editor the same list.
   */
  embeds?: readonly EmbedProvider[] | undefined;
}
