import type { BodyNode } from '@bates-solutions/content-core';
import { describe, expect, it, vi } from 'vitest';
import { renderBody, type UnknownType } from '../render/index.js';
import { doc, image, link, node, p, table, td, text, th } from './fixtures.js';

const render = (...content: BodyNode[]): string => renderBody(doc(...content));

describe('renderBody nodes', () => {
  it('renders an empty document as nothing', () => {
    expect(render()).toBe('');
  });

  it('renders paragraphs, empty ones included', () => {
    expect(render(p(text('One')), p())).toBe('<p>One</p><p></p>');
  });

  it('renders the StarterKit blocks as TipTap does', () => {
    expect(
      render(
        node('heading', { level: 2 }, text('H')),
        node('blockquote', undefined, p(text('q'))),
        node('bulletList', undefined, node('listItem', undefined, p(text('b')))),
        node('horizontalRule'),
        p(text('i'), node('hardBreak'), text('j'))
      )
    ).toBe(
      '<h2>H</h2><blockquote><p>q</p></blockquote><ul><li><p>b</p></li></ul><hr><p>i<br>j</p>'
    );
  });

  it('nests lists', () => {
    const inner = node('bulletList', undefined, node('listItem', undefined, p(text('b'))));
    expect(
      render(node('bulletList', undefined, node('listItem', undefined, p(text('a')), inner)))
    ).toBe('<ul><li><p>a</p><ul><li><p>b</p></li></ul></li></ul>');
  });

  describe('orderedList', () => {
    const item = node('listItem', undefined, p(text('i')));

    it('writes start only when it is not 1', () => {
      expect(render(node('orderedList', { start: 1 }, item))).toBe('<ol><li><p>i</p></li></ol>');
      expect(render(node('orderedList', { start: 3 }, item))).toBe(
        '<ol start="3"><li><p>i</p></li></ol>'
      );
      expect(render(node('orderedList', { start: 0 }, item))).toBe(
        '<ol start="0"><li><p>i</p></li></ol>'
      );
    });

    it('drops a start that is not a whole number', () => {
      for (const start of [2.5, '3', null, Number.MAX_VALUE]) {
        expect(render(node('orderedList', { start }, item))).toBe('<ol><li><p>i</p></li></ol>');
      }
    });

    it('keeps a valid marker type only', () => {
      expect(render(node('orderedList', { type: 'a' }, item))).toBe(
        '<ol type="a"><li><p>i</p></li></ol>'
      );
      expect(render(node('orderedList', { type: 'disc' }, item))).toBe(
        '<ol><li><p>i</p></li></ol>'
      );
    });
  });

  describe('heading', () => {
    const heading = (level: unknown): BodyNode => node('heading', { level }, text('H'));

    it('keeps levels 2 to 4 by default and moves others to the nearest', () => {
      expect([1, 2, 3, 4, 5, 6].map((level) => render(heading(level)))).toEqual([
        '<h2>H</h2>',
        '<h2>H</h2>',
        '<h3>H</h3>',
        '<h4>H</h4>',
        '<h4>H</h4>',
        '<h4>H</h4>',
      ]);
    });

    it('uses the lowest level when the level is missing or not a whole number', () => {
      expect(render(node('heading', undefined, text('H')))).toBe('<h2>H</h2>');
      expect(render(heading('1'))).toBe('<h2>H</h2>');
      expect(render(heading(3.5))).toBe('<h2>H</h2>');
    });

    it('takes another range', () => {
      const body = doc(heading(1), heading(6));
      expect(renderBody(body, { headings: { min: 1, max: 6 } })).toBe('<h1>H</h1><h6>H</h6>');
      expect(renderBody(body, { headings: { min: 3, max: 3 } })).toBe('<h3>H</h3><h3>H</h3>');
    });

    it('refuses a bad range', () => {
      for (const headings of [
        { min: 4, max: 2 },
        { min: 0, max: 2 },
        { min: 2, max: 7 },
        { min: 2.5, max: 3 },
      ]) {
        expect(() => renderBody(doc(), { headings: headings as never })).toThrow(RangeError);
      }
    });
  });

  describe('codeBlock', () => {
    it('writes the text escaped, with a language class', () => {
      expect(render(node('codeBlock', { language: 'js' }, text('if (a < b) {}')))).toBe(
        '<pre><code class="language-js">if (a &lt; b) {}</code></pre>'
      );
    });

    it('keeps languages like c++ and c#', () => {
      expect(render(node('codeBlock', { language: 'c++' }, text('x')))).toBe(
        '<pre><code class="language-c++">x</code></pre>'
      );
      expect(render(node('codeBlock', { language: 'c#' }, text('x')))).toBe(
        '<pre><code class="language-c#">x</code></pre>'
      );
    });

    it('leaves out a missing or odd language', () => {
      for (const language of [undefined, null, 'JS', 'a b', '', 'x'.repeat(33), 7]) {
        expect(render(node('codeBlock', { language }, text('x')))).toBe(
          '<pre><code>x</code></pre>'
        );
      }
    });

    it('ignores marks and non-text children', () => {
      expect(
        render(
          node(
            'codeBlock',
            {},
            text('a', 'bold'),
            node('hardBreak'),
            { type: 'mention', text: '@x' },
            text('b')
          )
        )
      ).toBe('<pre><code>ab</code></pre>');
    });

    it('keeps newlines', () => {
      expect(render(node('codeBlock', {}, text('a\nb')))).toBe('<pre><code>a\nb</code></pre>');
    });
  });

  describe('image', () => {
    it('writes the TipTap attributes and lazy loading', () => {
      expect(
        render(
          image({ src: 'https://cdn.test/a.png', alt: 'A', title: 'T', width: 10, height: '20' })
        )
      ).toBe(
        '<img src="https://cdn.test/a.png" alt="A" title="T" width="10" height="20" loading="lazy">'
      );
    });

    it('leaves out empty or invalid optional attributes', () => {
      expect(
        render(image({ src: 'https://cdn.test/a.png', alt: null, width: -1, height: 1.5 }))
      ).toBe('<img src="https://cdn.test/a.png" loading="lazy">');
      expect(render(image({ src: 'https://cdn.test/a.png', width: '10px', height: 0 }))).toBe(
        '<img src="https://cdn.test/a.png" loading="lazy">'
      );
      expect(render(image({ src: 'https://cdn.test/a.png', width: 100_001 }))).toBe(
        '<img src="https://cdn.test/a.png" loading="lazy">'
      );
    });

    it('keeps an empty alt, which marks a decorative image', () => {
      expect(render(image({ src: 'https://cdn.test/a.png', alt: '' }))).toBe(
        '<img src="https://cdn.test/a.png" alt="" loading="lazy">'
      );
    });

    it('takes the loading option', () => {
      const body = doc(image({ src: 'https://cdn.test/a.png' }));
      expect(renderBody(body, { imageLoading: 'eager' })).toBe(
        '<img src="https://cdn.test/a.png" loading="eager">'
      );
      expect(renderBody(body, { imageLoading: 'auto' })).toBe('<img src="https://cdn.test/a.png">');
    });

    it('refuses an unknown loading value', () => {
      expect(() => renderBody(doc(), { imageLoading: 'soon' as never })).toThrow(RangeError);
    });

    it('drops an image without a usable src', () => {
      expect(render(image({}), image({ src: '/a.png' }), p(text('x')))).toBe('<p>x</p>');
    });
  });
});

describe('renderBody marks', () => {
  it('renders each built-in mark', () => {
    expect(
      render(
        p(
          text('b', 'bold'),
          text('i', 'italic'),
          text('s', 'strike'),
          text('u', 'underline'),
          text('c', 'code')
        )
      )
    ).toBe('<p><strong>b</strong><em>i</em><s>s</s><u>u</u><code>c</code></p>');
  });

  it("nests marks in TipTap's order whatever the stored order", () => {
    const marks = ['underline', 'strike', 'italic', 'code', 'bold', link('https://x.test')];
    expect(render(p(text('t', ...marks)))).toBe(
      '<p><a href="https://x.test" rel="noopener noreferrer"><strong><code><em><s><u>t</u></s></em></code></strong></a></p>'
    );
  });

  it('wraps a run of text that shares a mark once', () => {
    expect(render(p(text('a', 'bold'), text('b', 'bold', 'italic'), text('c', 'bold')))).toBe(
      '<p><strong>a<em>b</em>c</strong></p>'
    );
  });

  it('opens a new element when the outer mark changes', () => {
    expect(render(p(text('a', 'bold', 'italic'), text('b', 'italic')))).toBe(
      '<p><strong><em>a</em></strong><em>b</em></p>'
    );
  });

  it('splits links with different attributes', () => {
    expect(render(p(text('a', link('/a')), text('b', link('/b'))))).toBe(
      '<p><a href="/a">a</a><a href="/b">b</a></p>'
    );
  });

  it('splits links when one has an attribute the other lacks', () => {
    const one = { type: 'link', attrs: { href: '/a' } };
    const two = { type: 'link', attrs: { href: '/a', target: '_blank' } };
    expect(render(p(text('a', one), text('b', two)))).toBe(
      '<p><a href="/a">a</a><a href="/a" target="_blank" rel="noopener noreferrer">b</a></p>'
    );
    expect(render(p(text('a', two), text('b', one)))).toBe(
      '<p><a href="/a" target="_blank" rel="noopener noreferrer">a</a><a href="/a">b</a></p>'
    );
  });

  it('joins links with the same attributes in any key order', () => {
    const one = { type: 'link', attrs: { href: '/a', target: null } };
    const two = { type: 'link', attrs: { target: null, href: '/a' } };
    expect(render(p(text('a', one), text('b', two)))).toBe('<p><a href="/a">ab</a></p>');
  });

  it('applies a mark once when it repeats', () => {
    expect(render(p(text('a', 'bold', 'bold')))).toBe('<p><strong>a</strong></p>');
  });

  it('applies marks to a line break', () => {
    expect(render(p(text('a', 'bold'), { type: 'hardBreak', marks: [{ type: 'bold' }] }))).toBe(
      '<p><strong>a<br></strong></p>'
    );
  });

  describe('link', () => {
    it('adds noopener noreferrer to external links', () => {
      expect(render(p(text('x', link('https://x.test/a'))))).toBe(
        '<p><a href="https://x.test/a" rel="noopener noreferrer">x</a></p>'
      );
    });

    it('leaves rel off internal links, mailto and tel', () => {
      expect(render(p(text('x', link('/about')), text('y', link('#top'))))).toBe(
        '<p><a href="/about">x</a><a href="#top">y</a></p>'
      );
      expect(
        render(p(text('m', link('mailto:a@b.test')), text('t', link('tel:+15551234567'))))
      ).toBe('<p><a href="mailto:a@b.test">m</a><a href="tel:+15551234567">t</a></p>');
    });

    it('keeps target _blank only, with noopener noreferrer', () => {
      expect(render(p(text('x', link('/a', { target: '_blank' }))))).toBe(
        '<p><a href="/a" target="_blank" rel="noopener noreferrer">x</a></p>'
      );
      expect(render(p(text('x', link('/a', { target: '_top' }))))).toBe(
        '<p><a href="/a">x</a></p>'
      );
    });

    it('keeps known rel tokens from the stored link', () => {
      expect(
        render(p(text('x', link('https://x.test', { rel: 'noopener noreferrer nofollow' }))))
      ).toBe('<p><a href="https://x.test" rel="noopener noreferrer nofollow">x</a></p>');
      expect(render(p(text('x', link('/a', { rel: 'Sponsored  me opener' }))))).toBe(
        '<p><a href="/a" rel="sponsored">x</a></p>'
      );
    });

    it('drops a link without a usable href and keeps its text', () => {
      expect(render(p(text('x', link('page.html'), 'bold')))).toBe('<p><strong>x</strong></p>');
      expect(render(p(text('x', { type: 'link' })))).toBe('<p>x</p>');
    });
  });
});

describe('renderBody tables', () => {
  it('renders a table as TipTap does, less widths', () => {
    expect(render(table([th('A'), th('B')], [td('1'), td('2')]))).toBe(
      '<table><tbody><tr><th><p>A</p></th><th><p>B</p></th></tr>' +
        '<tr><td><p>1</p></td><td><p>2</p></td></tr></tbody></table>'
    );
  });

  it('writes merged cells and leaves out spans of 1', () => {
    expect(
      render(table([th('a', { colspan: 2, rowspan: 1 }), td('b', { colspan: 1, rowspan: 3 })]))
    ).toBe(
      '<table><tbody><tr><th colspan="2"><p>a</p></th><td rowspan="3"><p>b</p></td></tr></tbody></table>'
    );
  });

  it.each([
    ['zero', 0],
    ['negative', -2],
    ['fractional', 2.5],
    ['a string', '2'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['null', null],
    ['an array', [2]],
  ])('leaves out a span that is %s', (_label, value) => {
    expect(render(table([td('a', { colspan: value, rowspan: value })]))).toBe(
      '<table><tbody><tr><td><p>a</p></td></tr></tbody></table>'
    );
  });

  it('caps a span at 100', () => {
    expect(render(table([td('a', { colspan: 101, rowspan: 1e9 })]))).toBe(
      '<table><tbody><tr><td colspan="100" rowspan="100"><p>a</p></td></tr></tbody></table>'
    );
  });

  it('renders blocks and marks inside cells', () => {
    expect(
      render(
        table([
          td([
            node('heading', { level: 3 }, text('H')),
            p(text('b', 'bold'), text('l', link('/x'))),
            node('bulletList', undefined, node('listItem', undefined, p(text('i')))),
          ]),
        ])
      )
    ).toBe(
      '<table><tbody><tr><td><h3>H</h3><p><strong>b</strong><a href="/x">l</a></p>' +
        '<ul><li><p>i</p></li></ul></td></tr></tbody></table>'
    );
  });

  it('writes no width, alignment or style a cell stores', () => {
    const html = render(
      table([td('a', { colwidth: [200], align: 'center', style: 'color:red', class: 'x' })])
    );
    expect(html).toBe('<table><tbody><tr><td><p>a</p></td></tr></tbody></table>');
  });

  it('renders an empty table and row as their elements', () => {
    expect(render(node('table'), node('table', undefined, node('tableRow')))).toBe(
      '<table><tbody></tbody></table><table><tbody><tr></tr></tbody></table>'
    );
  });
});

describe('renderBody options', () => {
  it('renders your own node types, with their children', () => {
    const callout = node('callout', { tone: 'warn' }, p(text('Hot', 'bold')));
    const html = renderBody(doc(callout), {
      nodes: {
        callout: (n, children) =>
          `<aside data-tone="${String(n.attrs?.['tone'])}">${children()}</aside>`,
      },
    });
    expect(html).toBe('<aside data-tone="warn"><p><strong>Hot</strong></p></aside>');
  });

  it('passes the options down to children of your own nodes', () => {
    const html = renderBody(doc(node('box', undefined, node('heading', { level: 1 }, text('H')))), {
      nodes: { box: (_n, children) => `<div>${children()}</div>` },
      headings: { min: 3, max: 4 },
    });
    expect(html).toBe('<div><h3>H</h3></div>');
  });

  it('replaces a built-in node', () => {
    expect(
      renderBody(doc(p(text('x'))), { nodes: { paragraph: (_n, c) => `<div>${c()}</div>` } })
    ).toBe('<div>x</div>');
  });

  it('renders your own marks inside the built-in ones', () => {
    const html = renderBody(doc(p(text('x', 'highlight', 'bold'))), {
      marks: { highlight: (_m, content) => `<mark>${content}</mark>` },
    });
    expect(html).toBe('<p><strong><mark>x</mark></strong></p>');
  });

  it('replaces a built-in mark, keeping its place in the order', () => {
    const html = renderBody(doc(p(text('x', 'italic', 'bold'))), {
      marks: { bold: (_m, content) => `<b>${content}</b>` },
    });
    expect(html).toBe('<p><b><em>x</em></b></p>');
  });

  it('drops unknown nodes whole and reports them', () => {
    const onUnknown = vi.fn<(unknown: UnknownType) => void>();
    const html = renderBody(
      doc(
        p(text('a')),
        node('taskList', undefined, node('taskItem', undefined, p(text('item')))),
        p(text('b'))
      ),
      { onUnknown }
    );
    expect(html).toBe('<p>a</p><p>b</p>');
    expect(onUnknown.mock.calls).toEqual([[{ kind: 'node', type: 'taskList' }]]);
  });

  it('drops unknown marks, keeps their text and reports them', () => {
    const onUnknown = vi.fn<(unknown: UnknownType) => void>();
    expect(renderBody(doc(p(text('a', 'highlight', 'bold'))), { onUnknown })).toBe(
      '<p><strong>a</strong></p>'
    );
    expect(onUnknown.mock.calls).toEqual([[{ kind: 'mark', type: 'highlight' }]]);
  });

  it('leaves no empty mark element around a dropped node', () => {
    expect(render(p(text('a'), { type: 'mention', marks: [{ type: 'bold' }] }))).toBe('<p>a</p>');
  });

  it('treats a nested doc as unknown', () => {
    expect(render(node('doc', undefined, p(text('x'))))).toBe('');
  });

  it('does not mutate the body', () => {
    const body = doc(p(text('t', 'underline', 'bold')));
    const copy: unknown = JSON.parse(JSON.stringify(body));
    renderBody(body);
    expect(body).toEqual(copy);
  });
});
