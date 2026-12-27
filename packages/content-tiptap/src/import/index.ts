import type { Body } from '@bates-solutions/content-core';
import { getSchema } from '@tiptap/core';
import { DOMParser as ProseMirrorParser } from '@tiptap/pm/model';
import { contentExtensions, type ContentExtensionsOptions } from '../editor/extensions.js';
import { parseBody } from '../render/render.js';
import { prepare, type ImportWarning } from './warnings.js';

export type { ImportWarning, ImportWarningReason } from './warnings.js';

/**
 * Anything with a `DOMParser`'s `parseFromString`: the browser's own, or a
 * server-side DOM's, such as happy-dom's `new window.DOMParser()`.
 */
export interface HtmlParser {
  parseFromString(source: string, type: 'text/html'): { body: unknown };
}

export interface HtmlToBodyOptions extends Omit<ContentExtensionsOptions, 'placeholder'> {
  /** Parses the HTML. The caller owns it, so close a server-side DOM's window when done. */
  parser: HtmlParser;
}

export interface ImportedBody {
  /** The body, checked by `parseBody`: ready to store. */
  body: Body;
  /** What the HTML held that the body doesn't, in document order. Empty when nothing was lost. */
  warnings: ImportWarning[];
}

/** A whole document rather than a fragment: parsed as it is, so its `<head>` stays out of the body. */
const DOCUMENT = /^\s*(?:<!doctype\b|<html\b)/i;

/**
 * Converts HTML from another system into a content body, for a migration. It
 * reads the HTML with the same rules the editor applies to a paste, built from
 * `contentExtensions()` with your options, so pass the same headings, embed
 * providers and extensions as your editor and renderer.
 *
 * What it can't keep is listed in `warnings`: scripts, styles and forms
 * (removed with their content), images and videos with refused URLs, iframes
 * no embed provider takes, table captions (moved out before the table), tables
 * inside a table cell or with `tables: false` (flattened to paragraphs), tables
 * in a `<pre>` or figure caption (flattened to their text) and
 * other elements with no counterpart (text kept, markup lost). Inline styles, classes and ids
 * are dropped without a warning, as are layout wrappers such as `div`.
 *
 * Throws a `TypeError` when the parser returns no body, or when the result is
 * not a body `parseBody` accepts, such as one nested deeper than content-core
 * allows. Catch it per post, so one bad post doesn't stop a migration.
 */
export function htmlToBody(html: string, options: HtmlToBodyOptions): ImportedBody {
  const { parser, ...extensionOptions } = options;
  const schema = getSchema(contentExtensions(extensionOptions));
  const source = DOCUMENT.test(html) ? html : `<!DOCTYPE html><html><body>${html}</body></html>`;
  const root = parser.parseFromString(source, 'text/html').body;
  if (typeof root !== 'object' || root === null) {
    throw new TypeError('htmlToBody: the parser returned a document with no body');
  }
  const body = root as HTMLElement;
  const warnings = prepare(body, schema, {
    video: options.video !== false,
    embeds: options.embeds !== false,
  });
  const doc = ProseMirrorParser.fromSchema(schema).parse(body);
  return { body: parseBody(doc.toJSON()), warnings };
}
