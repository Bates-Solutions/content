import type { BodyNode } from '@bates-solutions/content-core';
import { describe, expect, it } from 'vitest';
import { escapeHtml, htmlAttributes, imageSrc, linkHref, renderBody } from '../render/index.js';
import { doc, image, link, node, p, text } from './fixtures.js';

const render = (...content: BodyNode[]): string => renderBody(doc(...content));

/** URLs that run script, load data or leave the site in disguise. None may reach the output. */
const HOSTILE_URLS = [
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  'JAVASCRIPT:alert(1)',
  ' javascript:alert(1)',
  '\tjavascript:alert(1)',
  '\u0000javascript:alert(1)',
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  'javascript&colon;alert(1)',
  'javascript&#58;alert(1)',
  '&#106;avascript:alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  'DATA:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
  'file:///etc/passwd',
  '//evil.test/x',
  '/\\evil.test/x',
  '/\t/evil.test/x',
  'https://ok.test/\nx',
];

describe('hostile URLs', () => {
  it.each(HOSTILE_URLS)('drops the link %j and keeps its text', (href) => {
    expect(render(p(text('x', link(href))))).toBe('<p>x</p>');
    expect(linkHref(href)).toBeUndefined();
  });

  it.each(HOSTILE_URLS)('drops the image %j', (src) => {
    expect(render(image({ src }))).toBe('');
    expect(imageSrc(src)).toBeUndefined();
  });

  it('refuses non-string URLs', () => {
    for (const value of [undefined, null, 1, {}, ['https://x.test'], true]) {
      expect(linkHref(value)).toBeUndefined();
      expect(imageSrc(value)).toBeUndefined();
    }
  });

  it('trims spaces and controls from the ends of an allowed URL', () => {
    expect(linkHref('  https://x.test/a \n')).toBe('https://x.test/a');
    expect(imageSrc('\u0001https://x.test/a.png ')).toBe('https://x.test/a.png');
  });

  it('refuses relative and odd image URLs that links allow', () => {
    for (const src of [
      '/a.png',
      '#a',
      'mailto:a@b.test',
      'https://',
      'https:///x',
      'https:\\\\x',
    ]) {
      expect(imageSrc(src)).toBeUndefined();
    }
  });
});

describe('escaping', () => {
  it('escapes markup in text', () => {
    expect(render(p(text('<script>alert("x")</script> & \'y\'')))).toBe(
      '<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;</p>'
    );
  });

  it('escapes entities in text rather than decoding them', () => {
    expect(render(p(text('&lt;b&gt;')))).toBe('<p>&amp;lt;b&amp;gt;</p>');
  });

  it('keeps quotes in attributes from breaking out', () => {
    const html = render(
      image({
        src: 'https://x.test/a.png?q="><script>alert(1)</script>',
        alt: '" onerror="alert(1)',
        title: "' onload='alert(1)",
      })
    );
    expect(html).toBe(
      '<img src="https://x.test/a.png?q=&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;" alt="&quot; onerror=&quot;alert(1)" title="&#39; onload=&#39;alert(1)" loading="lazy">'
    );
  });

  it('escapes a link href', () => {
    expect(render(p(text('x', link('/a?b="c"&d=<e>'))))).toBe(
      '<p><a href="/a?b=&quot;c&quot;&amp;d=&lt;e&gt;">x</a></p>'
    );
  });
});

describe('attributes from content', () => {
  it('never copies an attribute it does not know', () => {
    const html = render(
      image({ src: 'https://x.test/a.png', onerror: 'alert(1)', style: 'x', class: 'y' }),
      node('paragraph', { onclick: 'alert(1)', class: 'x', id: 'y' }, text('p')),
      p(text('l', link('/a', { onclick: 'alert(1)', style: 'x', class: 'y' })))
    );
    expect(html).toBe(
      '<img src="https://x.test/a.png" loading="lazy"><p>p</p><p><a href="/a">l</a></p>'
    );
    expect(html).not.toMatch(/onerror|onclick|style|class|id=/);
  });

  it('refuses injection through the code language', () => {
    for (const language of ['js" onmouseover="alert(1)', 'js><script>', "js' x='"]) {
      expect(render(node('codeBlock', { language }, text('x')))).toBe('<pre><code>x</code></pre>');
    }
  });

  it('refuses a target other than _blank', () => {
    expect(render(p(text('x', link('/a', { target: '_blank" onclick="alert(1)' }))))).toBe(
      '<p><a href="/a">x</a></p>'
    );
  });

  it('keeps rel to known tokens', () => {
    expect(render(p(text('x', link('/a', { rel: 'nofollow" onclick="alert(1)' }))))).toBe(
      '<p><a href="/a">x</a></p>'
    );
  });
});

describe('tables', () => {
  it('escapes text in cells', () => {
    const html = renderBody(
      doc(
        node(
          'table',
          undefined,
          node('tableRow', undefined, node('tableCell', undefined, p(text('<script>x</script>'))))
        )
      )
    );
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>');
  });

  it('writes nothing but spans from cell attributes', () => {
    const html = renderBody(
      doc(
        node(
          'table',
          { style: 'x', class: 'y', onclick: 'alert(1)' },
          node(
            'tableRow',
            { style: 'x' },
            node(
              'tableHeader',
              { colwidth: ['"><script>'], align: '"><b>', onmouseover: 'alert(1)', colspan: 2 },
              p(text('a'))
            )
          )
        )
      )
    );
    expect(html).toBe('<table><tbody><tr><th colspan="2"><p>a</p></th></tr></tbody></table>');
  });
});

describe('unknown node types', () => {
  it.each(['script', 'iframe', 'style', 'object', 'embed', 'svg', 'html', 'rawHtml'])(
    'drops a %s node and its content',
    (type) => {
      expect(render(node(type, { src: 'https://evil.test' }, text('alert(1)')))).toBe('');
    }
  );

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'])(
    'does not take a %s type from Object.prototype',
    (type) => {
      const nodes = {};
      const marks = {};
      expect(renderBody(doc(node(type, undefined, text('x'))), { nodes, marks })).toBe('');
      expect(renderBody(doc(p(text('x', type))), { nodes, marks })).toBe('<p>x</p>');
    }
  );
});

describe('invalid bodies', () => {
  const invalid: [string, unknown][] = [
    ['not an object', 'text'],
    ['null', null],
    ['a root that is not doc', { type: 'paragraph', content: [] }],
    ['a node without a type', { type: 'doc', content: [{ text: 'x' }] }],
    ['text that is not a string', { type: 'doc', content: [{ type: 'text', text: 1 }] }],
    ['marks that are not an array', { type: 'doc', content: [{ type: 'text', marks: 'bold' }] }],
  ];

  it.each(invalid)('throws a TypeError for %s', (_label, body) => {
    expect(() => renderBody(body as never)).toThrow(TypeError);
  });

  it('throws for a body nested past the depth limit instead of overflowing', () => {
    let deep: BodyNode = text('x');
    for (let i = 0; i < 100; i += 1) deep = node('blockquote', undefined, deep);
    expect(() => renderBody(doc(deep))).toThrow(/nested deeper/);
  });

  it('compares deeply nested mark attributes without overflowing', () => {
    const deep = (): Record<string, unknown> => {
      let value: Record<string, unknown> = {};
      for (let i = 0; i < 20_000; i += 1) value = { d: value };
      return value;
    };
    // Two separate objects, so the comparison has to walk them.
    const one = { type: 'link', attrs: { href: '/a', extra: deep() } };
    const two = { type: 'link', attrs: { href: '/a', extra: deep() } };
    expect(render(p(text('a', one), text('b', two)))).toBe(
      '<p><a href="/a">a</a><a href="/a">b</a></p>'
    );
  });

  it('still joins marks whose attributes nest a little', () => {
    const attrs = { href: '/a', data: { a: { b: { c: 1 } } } };
    const one = { type: 'link', attrs };
    const two = { type: 'link', attrs: JSON.parse(JSON.stringify(attrs)) as typeof attrs };
    expect(render(p(text('a', one), text('b', two)))).toBe('<p><a href="/a">ab</a></p>');
  });

  it('names where the problem is', () => {
    expect(() => renderBody({ type: 'doc', content: [{ type: '' }] } as never)).toThrow(
      /Invalid body at content\.0\.type/
    );
  });
});

describe('helpers', () => {
  it('escapeHtml escapes the five markup characters', () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;'
    );
  });

  it('htmlAttributes writes escaped values in order and skips empty ones', () => {
    expect(htmlAttributes({ a: 'x"y', b: 2, c: true, d: false, e: undefined })).toBe(
      ' a="x&quot;y" b="2" c'
    );
  });

  it('htmlAttributes refuses a bad name', () => {
    for (const name of ['on click', 'a"b', 'A', '1a', '']) {
      expect(() => htmlAttributes({ [name]: 'x' })).toThrow(RangeError);
    }
  });
});
