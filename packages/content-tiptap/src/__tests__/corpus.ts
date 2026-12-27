import type { Body } from '@bates-solutions/content-core';
import { doc, image, link, node, p, table, td, text, th } from './fixtures.js';

const item = (value: string, ...rest: ReturnType<typeof node>[]) =>
  node('listItem', undefined, p(text(value)), ...rest);

/** Bodies the editor produces. The renderer must write the same HTML as TipTap for each. */
export const CORPUS: [string, Body][] = [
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
  ['table', doc(table([th('A'), th('B')], [td('1'), td('2')]))],
  ['table cells with the default spans', doc(table([td('a', { colspan: 1, rowspan: 1 })]))],
  [
    'table with merged cells',
    doc(table([th('wide', { colspan: 2 }), th('tall', { rowspan: 2 })], [td('a'), td('b')])),
  ],
  [
    'table with blocks in its cells',
    doc(
      table([
        td([
          p(text('x', 'bold'), text(' ', link('https://x.test')), node('hardBreak')),
          node('bulletList', undefined, item('one')),
        ]),
        td([image({ src: 'https://cdn.test/a.png', alt: 'A' }), p()]),
      ])
    ),
  ],
  ['table inside a blockquote', doc(node('blockquote', undefined, table([td('q')])))],
];
