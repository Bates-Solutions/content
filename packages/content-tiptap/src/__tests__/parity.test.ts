import type { Body } from '@bates-solutions/content-core';
import { generateHTML } from '@tiptap/html/server';
import { describe, expect, it } from 'vitest';
import { contentExtensions, editorContent, renderBody } from '../index.js';
import { CORPUS } from './corpus.js';
import { doc, image, link, node, p, table, td, text } from './fixtures.js';

/**
 * Makes two HTML strings comparable: attributes sorted in each tag, `rel`
 * dropped (the renderer adds `noopener noreferrer` to external links, the
 * editor stores none), `"` unescaped in text and `'` everywhere (the renderer
 * escapes them, TipTap doesn't; both read the same), and boolean attributes
 * written bare (the renderer writes `muted`, TipTap `muted=""`), and a
 * table's `<colgroup>` and width style dropped (the renderer writes no widths).
 * Everything else must match exactly.
 */
function normalise(html: string): string {
  return html
    .replace(/<table style="[^"]*">/g, '<table>')
    .replace(/<colgroup>.*?<\/colgroup>/g, '')
    .replace(/ (controls|muted|loop|playsinline|autoplay|allowfullscreen)=""/g, ' $1')
    .replace(/&#39;/g, "'")
    .replace(
      /<([a-z0-9]+)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>/g,
      (_tag, name: string, attrs: string) => {
        const list = (attrs.match(/[a-z-]+(?:="[^"]*")?/g) ?? []).filter(
          (a) => !a.startsWith('rel=')
        );
        return `<${name}${list
          .sort()
          .map((a) => ` ${a}`)
          .join('')}>`;
      }
    )
    .replace(/>([^<]*)</g, (_m, t: string) => `>${t.replace(/&quot;/g, '"')}<`);
}

const tiptap = (body: Body): string =>
  normalise(generateHTML(editorContent(body), contentExtensions()));
const ours = (body: Body): string => normalise(renderBody(body, { imageLoading: 'auto' }));

describe('renderBody matches TipTap', () => {
  it.each(CORPUS)('%s', (_label, body) => {
    expect(ours(body)).toBe(tiptap(body));
  });
});

/**
 * Where the renderer departs from TipTap on purpose, for bodies the editor
 * would not produce. Each case states both outputs, so a TipTap change shows.
 */
describe('deliberate differences', () => {
  it('drops a link with a refused URL; TipTap writes an empty href', () => {
    const body = doc(p(text('x', link('javascript:alert(1)'))));
    expect(ours(body)).toBe('<p>x</p>');
    expect(tiptap(body)).toBe('<p><a href="">x</a></p>');
  });

  it('drops an image with a relative URL; TipTap writes it', () => {
    const body = doc(image({ src: '/a.png' }));
    expect(ours(body)).toBe('');
    expect(tiptap(body)).toBe('<img src="/a.png">');
  });

  it.each([
    ['figure', { src: '/a.png' }],
    ['video', { src: 'http://cdn.test/v.mp4' }],
    ['embed', { provider: 'evil', id: 'x' }],
  ])('drops a %s the renderer refuses; TipTap shows an empty placeholder', (type, attrs) => {
    const body = doc(node(type, attrs));
    expect(ours(body)).toBe('');
    expect(tiptap(body)).toBe(`<div data-dropped="${type}"></div>`);
  });

  it('writes no stored column width; TipTap writes it on the cell and the col', () => {
    const body = doc(table([td('a', { colwidth: [120] })]));
    expect(renderBody(body)).toBe('<table><tbody><tr><td><p>a</p></td></tr></tbody></table>');
    const html = generateHTML(editorContent(body), contentExtensions());
    expect(html).toContain('colwidth="120"');
    expect(html).toContain('width: 120px');
  });

  it('writes no stored cell alignment, nor does the editor', () => {
    const body = doc(table([td('a', { align: 'right' })]));
    expect(ours(body)).toBe('<table><tbody><tr><td><p>a</p></td></tr></tbody></table>');
    expect(tiptap(body)).toBe(ours(body));
  });

  it('adds rel to external links, which the normaliser hides', () => {
    expect(renderBody(doc(p(text('l', link('https://x.test')))))).toContain(
      'rel="noopener noreferrer"'
    );
  });
});
