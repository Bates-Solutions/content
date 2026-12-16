import type { Body, BodyNode } from '@bates-solutions/content-core';
import { validBody } from './render.js';

/** Nodes whose children are lines, not paragraphs: list items, and the blocks inside one. */
const LINE_PARENTS = new Set(['bulletList', 'orderedList', 'listItem']);

/** A node that sits within a line: text, a line break, or anything with no content. */
function isInline(node: BodyNode): boolean {
  return node.type === 'text' || node.type === 'hardBreak' || node.content === undefined;
}

/**
 * True when the children form one line of text: all inline, or with any text
 * among them, so an inline node of your own with content (a mention) stays in
 * its sentence.
 */
function isLine(children: BodyNode[]): boolean {
  return (
    children.every(isInline) ||
    children.some((child) => child.type === 'text' || child.type === 'hardBreak')
  );
}

function textOf(node: BodyNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const children = node.content ?? [];
  if (isLine(children)) return children.map(textOf).join('');
  const separator = LINE_PARENTS.has(node.type) ? '\n' : '\n\n';
  return children
    .map(textOf)
    .filter((text) => text !== '')
    .join(separator);
}

/**
 * A body's plain text, for excerpts, reading time and search. Blocks are
 * separated by a blank line, list items and line breaks by a newline. Text in
 * every node is kept, your own node types included; images and other nodes
 * without text add nothing. Throws a `TypeError` for an invalid body.
 */
export function bodyText(body: Body): string {
  return textOf(validBody(body));
}
