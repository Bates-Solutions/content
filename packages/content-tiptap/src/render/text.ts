import type { Body, BodyNode } from '@bates-solutions/content-core';
import { parseBody } from './render.js';

/** Nodes whose children are lines, not paragraphs: list items, and the blocks inside one. */
const LINE_PARENTS = new Set(['bulletList', 'orderedList', 'listItem']);

/** Nodes that are one line of text, whatever their children: their text is joined as is. */
const LINE_NODES = new Set(['paragraph', 'heading', 'codeBlock']);

/** A node that sits within a line: text, a line break, or anything with no content. */
function isInline(node: BodyNode): boolean {
  return node.type === 'text' || node.type === 'hardBreak' || node.content === undefined;
}

function textOf(node: BodyNode): string {
  if (node.type === 'text') return node.text ?? '';
  if (node.type === 'hardBreak') return '\n';
  const children = node.content ?? [];
  if (LINE_NODES.has(node.type) || children.every(isInline)) {
    return children.map(textOf).join('');
  }
  // Blocks mixed with inline content: each run of inline children is one line.
  const parts: string[] = [];
  let line = '';
  for (const child of children) {
    if (isInline(child)) {
      line += textOf(child);
      continue;
    }
    parts.push(line, textOf(child));
    line = '';
  }
  parts.push(line);
  const separator = LINE_PARENTS.has(node.type) ? '\n' : '\n\n';
  return parts.filter((text) => text !== '').join(separator);
}

/**
 * A body's plain text, for excerpts, reading time and search. Blocks are
 * separated by a blank line, list items and line breaks by a newline. Text in
 * every node is kept, your own node types included; images and other nodes
 * without text add nothing. Throws a `TypeError` for an invalid body.
 */
export function bodyText(body: Body): string {
  return textOf(parseBody(body));
}
