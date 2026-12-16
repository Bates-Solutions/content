import type { Body } from '@bates-solutions/content-core';
import { generateHTML } from '@tiptap/html/server';
import { describe, expect, it } from 'vitest';
import { contentExtensions, editorContent, renderBody } from '../index.js';
import { doc, image, link, node, p, text } from './fixtures.js';

/**
 * Makes two HTML strings comparable: attributes sorted in each tag, `rel`
 * dropped (the renderer adds `noopener noreferrer` to external links, the
 * editor stores none), `"` unescaped in text and `'` everywhere (the renderer
 * escapes them, TipTap doesn't; both read the same), and boolean attributes
 * written bare (the renderer writes `muted`, TipTap `muted=""`). Everything
 * else must match exactly.
 */
function normalise(html: string): string {
  return html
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

const item = (value: string, ...rest: ReturnType<typeof node>[]) =>
  node('listItem', undefined, p(text(value)), ...rest);

/** Bodies the editor produces. The renderer must write the same HTML as TipTap for each. */
const CORPUS: [string, Body][] = [
  ['empty paragraph', doc(p())],
  ['heading below the range', doc(node('heading', { level: 1 }, text('H')))],
  ['heading above the range', doc(node('heading', { level: 6 }, text('H')))],
  ['paragraphs', doc(p(text('One')), p(text('Two')))],
  ...[2, 3, 4].map((level): [string, Body] => [
    `h${String(level)}`,
    doc(node('heading', { level }, text('H'))),
  ]),
  ...['bold', 'italic', 'strike', 'underline', 'code'].map((mark): [string, Body] => [
    mark,
    doc(p(text('x', mark))),
  ]),
  [
    'every mark at once',
    doc(p(text('t', 'underline', 'strike', 'italic', 'code', 'bold', link('https://x.test')))),
  ],
  [
    'marks shared across a run',
    doc(p(text('a', 'bold'), text('b', 'bold', 'italic'), text('c', 'bold'))),
  ],
  ['outer mark changes', doc(p(text('a', 'bold', 'italic'), text('b', 'italic')))],
  ...[
    'https://x.test/a?b=1&c=2',
    'http://x.test',
    'mailto:a@b.test',
    'tel:+15551234567',
    '/about',
    '#top',
  ].map((href): [string, Body] => [`link ${href}`, doc(p(text('l', link(href))))]),
  ['link opening a new tab', doc(p(text('l', link('https://x.test', { target: '_blank' }))))],
  ['links side by side', doc(p(text('a', link('/a')), text('b', link('/b'))))],
  ['hard break', doc(p(text('a'), node('hardBreak'), text('b')))],
  ['bullet list', doc(node('bulletList', undefined, item('a'), item('b')))],
  ['ordered list', doc(node('orderedList', { start: 1 }, item('a')))],
  ['ordered list from 3', doc(node('orderedList', { start: 3 }, item('a')))],
  [
    'nested lists',
    doc(node('bulletList', undefined, item('a', node('orderedList', undefined, item('a1'))))),
  ],
  ['blockquote', doc(node('blockquote', undefined, p(text('q')), p(text('r'))))],
  ['code block', doc(node('codeBlock', { language: null }, text('a < b && "c"')))],
  [
    'code block with language',
    doc(node('codeBlock', { language: 'ts' }, text('let a = 1;\nlet b;'))),
  ],
  ['horizontal rule', doc(p(text('a')), node('horizontalRule'), p(text('b')))],
  ['image', doc(image({ src: 'https://cdn.test/a.png' }))],
  [
    'image with every attribute',
    doc(
      image({
        src: 'https://cdn.test/a.png?x=1&y=2',
        alt: 'A "b"',
        title: "T's",
        width: 640,
        height: 480,
      })
    ),
  ],
  ['text needing escapes', doc(p(text(`<script>alert("x")</script> & 'y'`)))],
  ['figure', doc(node('figure', { src: 'https://cdn.test/a.png' }))],
  [
    'figure with every attribute',
    doc(
      node('figure', {
        src: 'https://cdn.test/a.png?x=1&y=2',
        alt: 'A "b"',
        width: 640,
        height: 480,
        caption: `<b>Cap</b> & 'c'`,
      })
    ),
  ],
  ['video', doc(node('video', { src: 'https://cdn.test/v.mp4' }))],
  [
    'video with every attribute',
    doc(
      node('video', {
        src: 'https://cdn.test/v.mp4',
        poster: 'https://cdn.test/p.jpg',
        width: 1280,
        height: 720,
        muted: true,
        loop: true,
        playsinline: true,
        autoplay: true,
      })
    ),
  ],
  [
    'video autoplaying with sound',
    doc(node('video', { src: 'https://cdn.test/v.mp4', autoplay: true })),
  ],
  ['YouTube embed', doc(node('embed', { provider: 'youtube', id: 'dQw4w9WgXcQ' }))],
  [
    'Vimeo embed with every attribute',
    doc(
      node('embed', { provider: 'vimeo', id: '76979871', title: 'T "q"', width: 640, height: 360 })
    ),
  ],
  [
    'media between paragraphs',
    doc(
      p(text('a')),
      node('figure', { src: 'https://cdn.test/a.png', caption: 'c' }),
      p(text('b'))
    ),
  ],
];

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

  it('adds rel to external links, which the normaliser hides', () => {
    expect(renderBody(doc(p(text('l', link('https://x.test')))))).toContain(
      'rel="noopener noreferrer"'
    );
  });
});
