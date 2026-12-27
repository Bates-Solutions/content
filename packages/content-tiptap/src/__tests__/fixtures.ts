import type { Body, BodyNode } from '@bates-solutions/content-core';
import type { BodyMark } from '../render/index.js';

export function doc(...content: BodyNode[]): Body {
  return { type: 'doc', content };
}

export function node(
  type: string,
  attrs?: Record<string, unknown>,
  ...content: BodyNode[]
): BodyNode {
  return {
    type,
    ...(attrs === undefined ? {} : { attrs }),
    ...(content.length === 0 ? {} : { content }),
  };
}

export function p(...content: BodyNode[]): BodyNode {
  return node('paragraph', undefined, ...content);
}

export function text(value: string, ...marks: (string | BodyMark)[]): BodyNode {
  const list = marks.map((mark) => (typeof mark === 'string' ? { type: mark } : mark));
  return { type: 'text', text: value, ...(list.length === 0 ? {} : { marks: list }) };
}

export function link(href: unknown, attrs: Record<string, unknown> = {}): BodyMark {
  return { type: 'link', attrs: { href, ...attrs } };
}

/** A table of rows, each a list of cells. */
export function table(...rows: BodyNode[][]): BodyNode {
  return node('table', undefined, ...rows.map((cells) => node('tableRow', undefined, ...cells)));
}

/** A table cell holding one paragraph of text, or the blocks given. */
export function td(content: string | BodyNode[], attrs?: Record<string, unknown>): BodyNode {
  return node('tableCell', attrs, ...(typeof content === 'string' ? [p(text(content))] : content));
}

/** A table header cell, as `td`. */
export function th(content: string | BodyNode[], attrs?: Record<string, unknown>): BodyNode {
  return node(
    'tableHeader',
    attrs,
    ...(typeof content === 'string' ? [p(text(content))] : content)
  );
}

export function image(attrs: Record<string, unknown>): BodyNode {
  return node('image', attrs);
}
