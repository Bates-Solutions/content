import { Mark, Node, getSchema } from '@tiptap/core';
import { Window } from 'happy-dom';
import { afterAll, describe, expect, it } from 'vitest';
import { contentExtensions } from '../editor/extensions.js';
import { htmlToBody, type HtmlToBodyOptions, type ImportWarning } from '../import/index.js';
import { EMPTY_BODY, parseBody, renderBody, type EmbedProvider } from '../render/index.js';
import { CORPUS } from './corpus.js';
import { doc, image, link, node, p, text } from './fixtures.js';

// This file runs in Vitest's node environment, with no DOM globals: the import
// must work in a migration script on a server, with only the parser it is given.
const window = new Window({ settings: { disableJavaScriptFileLoading: true } });
const parser = new window.DOMParser();
afterAll(async () => {
  await window.happyDOM.close();
});

const convert = (html: string, options: Omit<HtmlToBodyOptions, 'parser'> = {}) =>
  htmlToBody(html, { ...options, parser });
const bodyOf = (html: string, options?: Omit<HtmlToBodyOptions, 'parser'>) =>
  convert(html, options).body;
const reasons = (warnings: ImportWarning[]) => warnings.map((w) => `${w.tag}:${w.reason}`);

describe('htmlToBody', () => {
  it('runs with no DOM globals', () => {
    expect(typeof document).toBe('undefined');
    expect(bodyOf('<p>a</p>')).toEqual(doc(p(text('a'))));
  });

  it('keeps paragraphs and marks', () => {
    const { body, warnings } = convert(
      '<p>a <strong>b</strong> <em>c</em> <s>d</s> <u>e</u> <code>f</code></p><p>g<br>h</p>'
    );
    expect(body).toEqual(
      doc(
        p(
          text('a '),
          text('b', 'bold'),
          text(' '),
          text('c', 'italic'),
          text(' '),
          text('d', 'strike'),
          text(' '),
          text('e', 'underline'),
          text(' '),
          text('f', 'code')
        ),
        p(text('g'), node('hardBreak'), text('h'))
      )
    );
    expect(warnings).toEqual([]);
  });

  it('keeps lists, quotes, code and rules', () => {
    const body = bodyOf(
      '<ul><li>a</li></ul><ol start="3"><li>b</li></ol><blockquote><p>q</p></blockquote>' +
        '<pre><code class="language-TS">let a;</code></pre><hr>'
    );
    expect(body.content.map((n) => n.type)).toEqual([
      'bulletList',
      'orderedList',
      'blockquote',
      'codeBlock',
      'horizontalRule',
    ]);
    expect(body.content[1]?.attrs?.['start']).toBe(3);
    expect(body.content[3]).toEqual(node('codeBlock', { language: 'ts' }, text('let a;')));
  });

  it('moves headings into the range', () => {
    expect(bodyOf('<h1>a</h1><h6>b</h6>')).toEqual(
      doc(node('heading', { level: 2 }, text('a')), node('heading', { level: 4 }, text('b')))
    );
    expect(bodyOf('<h1>a</h1><h6>b</h6>', { headings: { min: 1, max: 3 } })).toEqual(
      doc(node('heading', { level: 1 }, text('a')), node('heading', { level: 3 }, text('b')))
    );
  });

  it('keeps links the renderer keeps and turns the rest into text, with a warning', () => {
    const { body, warnings } = convert(
      '<p><a href="https://x.test">a</a> <a href="/about">b</a> <a href="javascript:alert(1)">c</a> <a name="top">d</a></p>'
    );
    expect(body).toEqual(
      doc(
        p(
          text('a', link('https://x.test', { target: null, rel: null })),
          text(' '),
          text('b', link('/about', { target: null, rel: null })),
          text(' c d')
        )
      )
    );
    expect(warnings).toEqual([
      {
        tag: 'a',
        reason: 'url',
        url: 'javascript:alert(1)',
        message: 'Link kept as text: javascript:alert(1) is not a URL the renderer keeps.',
      },
    ]);
  });

  it('keeps absolute http and https images and drops the rest, with a warning', () => {
    const { body, warnings } = convert(
      '<img src="https://cdn.test/a.png" alt="A" width="640" height="480">' +
        '<img src="http://cdn.test/b.png"><img src="/c.png"><img src="data:image/png;base64,AAAA"><img>'
    );
    expect(body.content.map((n) => n.attrs?.['src'])).toEqual([
      'https://cdn.test/a.png',
      'http://cdn.test/b.png',
    ]);
    expect(body.content[0]?.attrs).toMatchObject({ alt: 'A', width: 640, height: 480 });
    expect(warnings.map((w) => w.url)).toEqual(['/c.png', 'data:image/png;base64,AAAA', '']);
    expect(warnings[2]?.message).toBe(
      'Image dropped: no src is not an absolute http or https URL.'
    );
  });

  it('reads a figure with a caption, and a figure of several images as its parts', () => {
    expect(
      bodyOf(
        '<figure><img src="https://cdn.test/a.png" alt="A"><figcaption>Cap <b>tion</b></figcaption></figure>'
      )
    ).toEqual(
      doc(
        node('figure', {
          src: 'https://cdn.test/a.png',
          alt: 'A',
          width: null,
          height: null,
          caption: 'Cap tion',
        })
      )
    );
    const { body, warnings } = convert(
      '<figure><img src="https://cdn.test/a.png"><img src="https://cdn.test/b.png"><figcaption>c</figcaption></figure>'
    );
    expect(body.content.map((n) => n.type)).toEqual(['image', 'image', 'paragraph']);
    expect(warnings).toEqual([]);
  });

  it('reads a video with a poster, or from its first https source', () => {
    expect(
      bodyOf(
        '<video src="https://cdn.test/v.mp4" poster="https://cdn.test/p.jpg" muted loop></video>'
      ).content[0]?.attrs
    ).toMatchObject({
      src: 'https://cdn.test/v.mp4',
      poster: 'https://cdn.test/p.jpg',
      muted: true,
      loop: true,
    });
    expect(
      bodyOf(
        '<video><source src="http://cdn.test/a.webm"><source src="https://cdn.test/b.mp4"></video>'
      ).content[0]?.attrs?.['src']
    ).toBe('https://cdn.test/b.mp4');
  });

  it('drops a video with no https URL, fallback text and all, with a warning', () => {
    const { body, warnings } = convert(
      '<video src="http://cdn.test/v.mp4">Your browser has no video</video><p>after</p>'
    );
    expect(body).toEqual(doc(p(text('after'))));
    expect(warnings).toEqual([
      {
        tag: 'video',
        reason: 'url',
        url: 'http://cdn.test/v.mp4',
        message: 'Video dropped: http://cdn.test/v.mp4 is not an absolute https URL.',
      },
    ]);
    expect(convert('<video><source src="/v.mp4"></video>').warnings[0]?.url).toBe('/v.mp4');
  });

  it('turns a provider iframe into an embed and drops the rest, with a warning', () => {
    const { body, warnings } = convert(
      '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" title="Song"></iframe>' +
        '<iframe src="https://maps.test/x">fallback</iframe>'
    );
    expect(body).toEqual(
      doc(
        node('embed', {
          provider: 'youtube',
          id: 'dQw4w9WgXcQ',
          title: 'Song',
          width: null,
          height: null,
        })
      )
    );
    expect(warnings).toEqual([
      {
        tag: 'iframe',
        reason: 'embed',
        url: 'https://maps.test/x',
        message: 'Iframe dropped: no embed provider takes https://maps.test/x.',
      },
    ]);
  });

  it('takes the embed providers you pass', () => {
    const maps: EmbedProvider = {
      name: 'maps',
      match: (url) => /^https:\/\/maps\.test\/([a-z]+)$/.exec(url)?.[1],
      src: (id) => `https://maps.test/${id}`,
    };
    const { body, warnings } = convert('<iframe src="https://maps.test/x"></iframe>', {
      embeds: [maps],
    });
    expect(body.content[0]?.attrs).toMatchObject({ provider: 'maps', id: 'x' });
    expect(warnings).toEqual([]);
  });

  it('says when a block is switched off', () => {
    const html =
      '<video src="https://cdn.test/v.mp4"></video><iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>';
    const { body, warnings } = convert(html, { video: false, embeds: false });
    expect(body).toEqual(EMPTY_BODY);
    expect(warnings).toEqual([
      {
        tag: 'video',
        reason: 'switched-off',
        message: 'Video dropped: video blocks are switched off.',
      },
      {
        tag: 'iframe',
        reason: 'switched-off',
        message: 'Iframe dropped: embed blocks are switched off.',
      },
    ]);
    // A figure switched off is read as its image and caption, which loses nothing.
    expect(
      convert('<figure><img src="https://cdn.test/a.png"><figcaption>c</figcaption></figure>', {
        figure: false,
      })
    ).toEqual({
      body: doc(
        image({ src: 'https://cdn.test/a.png', alt: null, title: null, width: null, height: null }),
        p(text('c'))
      ),
      warnings: [],
    });
  });

  it('removes scripts, styles and forms with what they hold', () => {
    const { body, warnings } = convert(
      '<p>a</p><script>alert(1)</script><style>p{}</style><form><label>Name <input></label><button>Go</button></form>' +
        '<object data="x"><p>fallback</p></object><svg><text>s</text></svg><p>b</p>'
    );
    expect(body).toEqual(doc(p(text('a')), p(text('b'))));
    expect(reasons(warnings)).toEqual([
      'script:removed',
      'style:removed',
      'form:removed',
      'object:removed',
      'svg:removed',
    ]);
  });

  it('keeps a table, its row groups read as one run of rows in order', () => {
    const { body, warnings } = convert(
      '<table><thead><tr><th>h1</th><th>h2</th></tr></thead>' +
        '<tbody><tr><td><p>a</p></td><td>b <a href="https://x.test">l</a></td></tr></tbody>' +
        '<tfoot><tr><td colspan="2">f</td></tr></tfoot></table>'
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><th><p>h1</p></th><th><p>h2</p></th></tr>' +
        '<tr><td><p>a</p></td><td><p>b <a href="https://x.test" rel="noopener noreferrer">l</a></p></td></tr>' +
        '<tr><td colspan="2"><p>f</p></td></tr></tbody></table>'
    );
    expect(body.content[0]?.content?.[0]?.content?.map((c) => c.type)).toEqual([
      'tableHeader',
      'tableHeader',
    ]);
    expect(warnings).toEqual([]);
  });

  it('keeps merged cells, blocks and images in cells, and ragged rows', () => {
    const { body, warnings } = convert(
      '<table><tr><td rowspan="2"><img src="https://cdn.test/a.png"></td><td><ul><li>i</li></ul></td></tr>' +
        '<tr><td><h2>h</h2>text</td><td>extra</td></tr><tr><td>short</td></tr></table>'
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><td rowspan="2"><img src="https://cdn.test/a.png" loading="lazy"></td>' +
        '<td><ul><li><p>i</p></li></ul></td></tr>' +
        '<tr><td><h2>h</h2><p>text</p></td><td><p>extra</p></td></tr>' +
        '<tr><td><p>short</p></td></tr></tbody></table>'
    );
    expect(warnings).toEqual([]);
  });

  it('caps spans and drops widths, alignment and styles, with no warning', () => {
    const { body, warnings } = convert(
      '<table style="width:100%" border="1" class="t"><colgroup><col width="80"></colgroup>' +
        '<tr><td style="text-align:right" align="right" width="50%" colspan="500">a</td></tr></table>'
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><td colspan="100"><p>a</p></td></tr></tbody></table>'
    );
    expect(warnings).toEqual([]);
  });

  it('moves a caption out before the table, with a warning', () => {
    const { body, warnings } = convert(
      '<table><caption>Results <b>2024</b></caption><tr><td>a</td></tr></table>'
    );
    expect(renderBody(body)).toBe(
      '<p>Results <strong>2024</strong></p><table><tbody><tr><td><p>a</p></td></tr></tbody></table>'
    );
    expect(warnings).toEqual([
      {
        tag: 'caption',
        reason: 'formatting',
        message: 'Table caption moved out of the table, as a paragraph before it.',
      },
    ]);
  });

  it('flattens a table inside a cell to paragraphs, with one warning', () => {
    const { body, warnings } = convert(
      '<table><tr><td>a<table><caption>c</caption><colgroup><col></colgroup>' +
        '<tr><td>x</td><td>y<table><tr><td>z</td></tr></table></td></tr></table></td><td>b</td></tr></table>'
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><td><p>a</p><p>c</p><p>x</p><p>y</p><p>z</p></td><td><p>b</p></td></tr></tbody></table>'
    );
    expect(warnings).toEqual([
      {
        tag: 'table',
        reason: 'table',
        message: "Table inside a table cell flattened to paragraphs: a cell can't hold a table.",
      },
    ]);
  });

  it('drops a table or row with no cells, with no warning', () => {
    const { body, warnings } = convert(
      '<table></table><table><tr></tr></table><table><tr></tr><tr><td>a</td></tr></table><p>z</p>'
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><td><p>a</p></td></tr></tbody></table><p>z</p>'
    );
    expect(warnings).toEqual([]);
  });

  it("keeps a table in a quote or after a list item's text", () => {
    const { body } = convert(
      '<blockquote><table><tr><td>q</td></tr></table></blockquote>' +
        '<ul><li>x<table><tr><td>t</td></tr></table></li></ul>'
    );
    expect(renderBody(body)).toBe(
      '<blockquote><table><tbody><tr><td><p>q</p></td></tr></tbody></table></blockquote>' +
        '<ul><li><p>x</p><table><tbody><tr><td><p>t</p></td></tr></tbody></table></li></ul>'
    );
  });

  it('flattens tables to paragraphs with tables off, with one warning each', () => {
    const { body, warnings } = convert(
      '<table><caption>T</caption><thead><tr><th>h</th></tr></thead><tbody><tr><td><p>a</p></td><td>b <a href="https://x.test">l</a></td></tr></tbody></table>',
      { tables: false }
    );
    expect(body.content.every((n) => n.type === 'paragraph')).toBe(true);
    expect(JSON.stringify(body)).toContain('https://x.test');
    expect(warnings).toEqual([
      {
        tag: 'table',
        reason: 'table',
        message: 'Table flattened to paragraphs: tables are switched off.',
      },
    ]);
  });

  it('returns ragged and merged tables the editor schema accepts', () => {
    const schema = getSchema(contentExtensions());
    for (const html of [
      '<table><tr><th colspan="2">h</th></tr><tr><td>a</td><td>b</td></tr></table>',
      '<table><tr><td>a</td><td>b</td><td>c</td></tr><tr><td rowspan="3">d</td></tr></table>',
    ]) {
      expect(() => {
        schema.nodeFromJSON(convert(html).body).check();
      }).not.toThrow();
    }
  });

  it.each([{}, { tables: false }])(
    'flattens a table inside a code block to its text, with a warning (%o)',
    (options) => {
      const { body, warnings } = convert(
        '<pre><code>before<table><caption>c</caption><tr><td>x</td><td>y<table><tr><td>z</td></tr></table></td></tr><tr></tr></table>after</code></pre>',
        options
      );
      expect(body.content.map((n) => n.type)).toEqual(['codeBlock']);
      expect(renderBody(body)).toBe('<pre><code>beforecxyzafter</code></pre>');
      expect(warnings).toEqual([
        {
          tag: 'table',
          reason: 'table',
          message: 'Table inside the <pre> flattened to its text: it holds plain text.',
        },
      ]);
    }
  );

  it('keeps a table that starts a list item in the item', () => {
    const { body, warnings } = convert(
      '<ul><li> <table><tr><td>t</td></tr></table>x</li><li>y</li></ul>'
    );
    expect(renderBody(body)).toBe(
      '<ul><li><p></p><table><tbody><tr><td><p>t</p></td></tr></tbody></table><p>x</p></li>' +
        '<li><p>y</p></li></ul>'
    );
    expect(warnings).toEqual([]);
  });

  it.each([
    ['inside a wrapper', '<div><table><tr><td>t</td></tr></table></div>'],
    [
      'a WordPress figure',
      '<figure class="wp-block-table"><table><tr><td>t</td></tr></table></figure>',
    ],
    ['after a comment', '<!-- c --><table><tr><td>t</td></tr></table>'],
    ['after an empty anchor', '<a id="t"></a><table><tr><td>t</td></tr></table>'],
  ])('keeps a table %s at the start of a list item in the item', (_, start) => {
    const { body } = convert(`<ul><li>${start}x</li><li>y</li></ul>`);
    expect(renderBody(body)).toBe(
      '<ul><li><p></p><table><tbody><tr><td><p>t</p></td></tr></tbody></table><p>x</p></li>' +
        '<li><p>y</p></li></ul>'
    );
  });

  it.each([
    ['an empty paragraph', '<p></p>', '<p></p>'],
    ['a no-break space', '<p>&nbsp;</p>', '<p>\u00a0</p>'],
    ['a bare no-break space', '&nbsp;', '<p>\u00a0</p>'],
  ])('adds no second paragraph to an item that starts with %s', (_, start, kept) => {
    const { body } = convert(`<ul><li>${start}<table><tr><td>t</td></tr></table></li></ul>`);
    expect(renderBody(body)).toBe(
      `<ul><li>${kept}<table><tbody><tr><td><p>t</p></td></tr></tbody></table></li></ul>`
    );
  });

  it('adds no paragraph before a table that follows text in a wrapper', () => {
    const { body } = convert('<ul><li><div>x<table><tr><td>t</td></tr></table></div></li></ul>');
    expect(renderBody(body)).toBe(
      '<ul><li><p>x</p><table><tbody><tr><td><p>t</p></td></tr></tbody></table></li></ul>'
    );
  });

  it('keeps no pasted column width', () => {
    const { body } = convert(
      '<table><colgroup><col width="80"></colgroup><tr><td colwidth="99999">a</td></tr></table>'
    );
    expect(body.content[0]?.content?.[0]?.content?.[0]?.attrs?.['colwidth']).toBeNull();
  });

  it('drops styles, classes and layout wrappers without a warning', () => {
    const { body, warnings } = convert(
      '<div class="post" style="color:red"><section><span style="font-size:20px" id="x">a <span class="y">b</span></span></section></div>'
    );
    expect(body).toEqual(doc(p(text('a b'))));
    expect(warnings).toEqual([]);
  });

  it('keeps the text of an element it has no counterpart for, with a warning', () => {
    const { body, warnings } = convert(
      '<p>E = mc<sup>2</sup> <mark>m</mark></p><dl><dt>t</dt><dd>d</dd></dl>'
    );
    expect(JSON.stringify(body)).toContain('E = mc2 m');
    expect(reasons(warnings)).toEqual([
      'sup:unsupported',
      'mark:unsupported',
      'dl:unsupported',
      'dt:unsupported',
      'dd:unsupported',
    ]);
    expect(warnings[0]?.message).toBe(
      '<sup> has no counterpart: its text is kept, its markup lost.'
    );
  });

  it('warns when inline code takes the formatting around or inside it', () => {
    const { body, warnings } = convert(
      '<p><a href="https://x.test"><code>fn()</code></a> <code><b>x</b></code> <strong>s <code>c</code></strong></p>'
    );
    expect(body).toEqual(
      doc(
        p(
          text('fn()', 'code'),
          text(' '),
          text('x', 'code'),
          text(' '),
          text('s ', 'bold'),
          text('c', 'code')
        )
      )
    );
    expect(warnings).toEqual([
      {
        tag: 'a',
        reason: 'formatting',
        url: 'https://x.test',
        message:
          "<a> lost: it can't be combined with the <code> it is in or around. Its text is kept.",
      },
      {
        tag: 'b',
        reason: 'formatting',
        message:
          "<b> lost: it can't be combined with the <code> it is in or around. Its text is kept.",
      },
      {
        tag: 'strong',
        reason: 'formatting',
        message:
          "<strong> lost: it can't be combined with the <code> it is in or around. Its text is kept.",
      },
    ]);
  });

  it.each([
    ['script', '<script>alert(1)</script>'],
    ['style', '<style>p{}</style>'],
    ['noscript', '<noscript><p>x</p></noscript>'],
    ['template', '<template><p>x</p></template>'],
    ['form', '<form><p>x</p></form>'],
    ['button', '<button>x</button>'],
    ['input', '<input value="x">'],
    ['select', '<select><option>x</option></select>'],
    ['textarea', '<textarea>x</textarea>'],
    ['object', '<object data="https://x.test/a"><p>x</p></object>'],
    ['embed', '<embed src="https://x.test/a">'],
    ['svg', '<svg><text>x</text></svg>'],
    ['canvas', '<canvas>x</canvas>'],
    ['audio', '<audio src="https://x.test/a.mp3">x</audio>'],
    ['map', '<map name="m"><area href="https://x.test">x</map>'],
  ])('removes a %s with its content', (tag, html) => {
    expect(convert(`<p>a</p>${html}`)).toEqual({
      body: doc(p(text('a'))),
      warnings: [{ tag, reason: 'removed', message: `<${tag}> removed with everything in it.` }],
    });
  });

  it.each([
    ['div', '<div>x</div>'],
    ['span', '<span>x</span>'],
    ['section', '<section>x</section>'],
    ['article', '<article>x</article>'],
    ['main', '<main>x</main>'],
    ['header', '<header>x</header>'],
    ['footer', '<footer>x</footer>'],
    ['aside', '<aside>x</aside>'],
    ['nav', '<nav>x</nav>'],
    ['font', '<font color="red">x</font>'],
    ['center', '<center>x</center>'],
    [
      'picture',
      '<picture><source srcset="https://x.test/a.webp"><img src="https://x.test/a.png"></picture>',
    ],
  ])('reads a %s as its content, with no warning', (_tag, html) => {
    const { body, warnings } = convert(html);
    expect(body.content).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('keeps a mark nested in its own kind, with no warning', () => {
    const { body, warnings } = convert(
      '<p><b><strong>a</strong></b> <em><i>b</i></em> <code><code>c</code></code></p>'
    );
    expect(body).toEqual(
      doc(p(text('a', 'bold'), text(' '), text('b', 'italic'), text(' '), text('c', 'code')))
    );
    expect(warnings).toEqual([]);
  });

  it('reads an element a rule turned down as its content, with no warning', () => {
    // Google Docs wraps a pasted document in a <b> that isn't bold.
    const { body, warnings } = convert(
      '<b style="font-weight:normal" id="docs-internal-guid-1"><p>a</p></b><p><i style="font-style:normal">b</i></p>'
    );
    expect(body).toEqual(doc(p(text('a')), p(text('b'))));
    expect(warnings).toEqual([]);
  });

  it('warns when a link wraps an image or other media block', () => {
    const { body, warnings } = convert(
      '<p><a href="https://x.test/big.png"><img src="https://x.test/a.png"></a></p>'
    );
    expect(body.content.map((n) => n.type)).toContain('image');
    expect(warnings).toEqual([
      {
        tag: 'a',
        reason: 'formatting',
        url: 'https://x.test/big.png',
        message: "<a> lost on the <img> inside it: that block can't carry it.",
      },
    ]);
    // Bold around an image loses nothing anyone sees.
    expect(convert('<b><img src="https://x.test/a.png"></b>').warnings).toEqual([]);
  });

  it('warns when a link sits in a figure caption or a code block', () => {
    const { body, warnings } = convert(
      '<figure><img src="https://x.test/a.png"><figcaption>Photo by <a href="https://x.test/me">me</a></figcaption></figure>' +
        '<pre><code>see <a href="https://x.test/docs">docs</a> <b>now</b></code></pre>'
    );
    expect(body.content[0]?.attrs?.['caption']).toBe('Photo by me');
    expect(body.content[1]).toEqual(node('codeBlock', { language: null }, text('see docs now')));
    expect(warnings).toEqual([
      {
        tag: 'a',
        reason: 'formatting',
        url: 'https://x.test/me',
        message: '<a> lost inside the <figure>: it holds plain text. Its text is kept.',
      },
      {
        tag: 'a',
        reason: 'formatting',
        url: 'https://x.test/docs',
        message: '<a> lost inside the <pre>: it holds plain text. Its text is kept.',
      },
    ]);
  });

  it('follows ignore and skip rules from your extensions', () => {
    // An ignored element goes with its content, so nothing in it warns.
    const Ignored = Mark.create({
      name: 'ignored',
      parseHTML: () => [{ tag: 'kbd', ignore: true }],
      renderHTML: () => ['span', 0],
    });
    // A skipped element is read as its content, even where the rule's own type
    // is an atom, so what is in it still warns.
    const Skipped = Node.create({
      name: 'skipped',
      group: 'block',
      atom: true,
      parseHTML: () => [{ tag: 'samp', skip: true }],
      renderHTML: () => ['div'],
    });
    const { body, warnings } = convert(
      '<p>a<kbd>gone <sup>1</sup></kbd><samp>b<sup>2</sup></samp></p>',
      {
        extra: [Ignored, Skipped],
      }
    );
    expect(body).toEqual(doc(p(text('ab2'))));
    expect(reasons(warnings)).toEqual(['sup:unsupported']);
  });

  it('warns when a link wraps a code block, and not a blockquote or line break', () => {
    expect(convert('<a href="https://x.test"><pre>code</pre></a>').warnings).toEqual([
      {
        tag: 'a',
        reason: 'formatting',
        url: 'https://x.test',
        message: "<a> lost on the <pre> inside it: that block can't carry it.",
      },
    ]);
    expect(
      convert(
        '<a href="https://x.test"><blockquote><p>q</p></blockquote></a><p><a href="https://x.test">a<br>b</a></p>'
      ).warnings
    ).toEqual([]);
  });

  it('removes scripts and form controls inside a figure caption or code block', () => {
    const { body, warnings } = convert(
      '<figure><img src="https://x.test/a.png"><figcaption>Credit<script>alert(1)</script><style>.x{}</style></figcaption></figure>' +
        '<pre><code>a<textarea>b</textarea><form><input><select><option>c</option></select></form></code></pre>'
    );
    expect(body.content[0]?.attrs?.['caption']).toBe('Credit');
    expect(body.content[1]).toEqual(node('codeBlock', { language: null }, text('a')));
    expect(reasons(warnings)).toEqual([
      'script:removed',
      'style:removed',
      'textarea:removed',
      'form:removed',
    ]);
  });

  it('reports the mark ProseMirror drops when two exclude each other', () => {
    // ProseMirror adds the inner mark to the outer: the inner one wins.
    const Alpha = Mark.create({
      name: 'alpha',
      excludes: 'beta',
      parseHTML: () => [{ tag: 'ins' }],
      renderHTML: () => ['ins', 0],
    });
    const Beta = Mark.create({
      name: 'beta',
      excludes: 'alpha',
      parseHTML: () => [{ tag: 'kbd' }],
      renderHTML: () => ['kbd', 0],
    });
    const { body, warnings } = convert('<p><ins><kbd>x</kbd></ins></p>', { extra: [Alpha, Beta] });
    expect(body).toEqual(doc(p(text('x', 'beta'))));
    expect(reasons(warnings)).toEqual(['ins:formatting']);
  });

  it('warns once for a mark lost to several', () => {
    const { warnings } = convert(
      '<p><a href="https://x.test"><code>x</code> <code>y</code></a></p>'
    );
    expect(reasons(warnings)).toEqual(['a:formatting']);
  });

  it('reads what an extension you add parses, with no warning', () => {
    const Superscript = Mark.create({
      name: 'superscript',
      parseHTML: () => [{ tag: 'sup' }],
      renderHTML: () => ['sup', 0],
    });
    const { body, warnings } = convert('<p>x<sup>2</sup></p>', { extra: [Superscript] });
    expect(body).toEqual(doc(p(text('x'), text('2', 'superscript'))));
    expect(warnings).toEqual([]);
  });

  it('reads markup inside a code block as its text, with no warning', () => {
    const { body, warnings } = convert(
      '<pre><code><span class="kw">let</span> a <b>=</b> 1;</code></pre>'
    );
    expect(body).toEqual(doc(node('codeBlock', { language: null }, text('let a = 1;'))));
    expect(warnings).toEqual([]);
  });

  it('reads the body of a whole document, leaving its head out', () => {
    const { body, warnings } = convert(
      '<!DOCTYPE html><html><head><title>Old</title><style>p{}</style></head><body><p>x</p><link rel="stylesheet" href="/a.css"></body></html>'
    );
    expect(body).toEqual(doc(p(text('x'))));
    expect(warnings).toEqual([]);
  });

  it('gives an empty body for empty input', () => {
    expect(convert('')).toEqual({ body: EMPTY_BODY, warnings: [] });
    expect(convert('  <div> </div> ')).toEqual({ body: EMPTY_BODY, warnings: [] });
  });

  it('lists warnings in document order', () => {
    const { warnings } = convert('<p><sup>1</sup></p><img src="/a"><p><a href="ftp://x">f</a></p>');
    expect(reasons(warnings)).toEqual(['sup:unsupported', 'img:url', 'a:url']);
  });

  it('lists a mark lost to one inside it at the mark, not where the loss shows', () => {
    const { warnings } = convert('<p><a href="https://x.test"><sup>1</sup><code>x</code></a></p>');
    expect(reasons(warnings)).toEqual(['a:formatting', 'sup:unsupported']);
  });

  it('returns a body parseBody accepts and renderBody renders', () => {
    const { body } = convert(
      '<h2>T</h2><p><a href="https://x.test">l</a></p><img src="https://cdn.test/a.png">'
    );
    expect(parseBody(body)).toEqual(body);
    expect(renderBody(body)).toBe(
      '<h2>T</h2><p><a href="https://x.test" rel="noopener noreferrer">l</a></p><img src="https://cdn.test/a.png" loading="lazy">'
    );
  });

  it('throws a TypeError when the parser returns no body', () => {
    expect(() =>
      htmlToBody('<p>a</p>', { parser: { parseFromString: () => ({ body: null }) } })
    ).toThrow(new TypeError('htmlToBody: the parser returned a document with no body'));
  });
});

/**
 * The renderer's own output must come back as a body that renders the same,
 * with no warnings: a site moving between two systems on this library, or
 * re-importing its own pages, loses nothing.
 */
describe('renderBody output reads back', () => {
  // Inline code takes no other mark in the editor, so it can't make that body; the
  // test above shows what an import does with one.
  it.each(CORPUS.filter(([label]) => label !== 'every mark at once'))('%s', (_label, body) => {
    const html = renderBody(body);
    const imported = convert(html);
    expect(imported.warnings).toEqual([]);
    expect(renderBody(imported.body)).toBe(html);
  });
});
