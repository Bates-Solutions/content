import { escapeHtml, htmlAttributes, type AttributeValue } from '../html.js';

/**
 * One element of a block's markup, built once and written two ways: as an HTML
 * string by the renderer and as a DOM spec by the editor, so both show a block
 * the same way.
 */
export interface BlockElement {
  tag: string;
  /** Written in this order; `true` writes the bare name, `false` or `undefined` skips it. */
  attributes: Readonly<Record<string, AttributeValue>>;
  /** Child elements, and plain text, escaped when written. */
  children?: readonly (BlockElement | string)[];
}

/** Elements with no closing tag. */
const VOID = new Set(['img']);

/** The element as HTML, every attribute and text escaped. */
export function elementHtml(element: BlockElement): string {
  const open = `<${element.tag}${htmlAttributes(element.attributes)}>`;
  if (VOID.has(element.tag)) return open;
  const inner = (element.children ?? [])
    .map((child) => (typeof child === 'string' ? escapeHtml(child) : elementHtml(child)))
    .join('');
  return `${open}${inner}</${element.tag}>`;
}

/** The stored attributes as a record: an object, or an empty one for anything else. */
export function attributeRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A string with something other than spaces in it, or null. */
export function someText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}
