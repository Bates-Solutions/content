// @vitest-environment happy-dom
import type { Body, BodyNode } from '@bates-solutions/content-core';
import { Editor, Node } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { contentExtensions, editorContent, parseBody, renderBody } from '../index.js';
import { doc, image, link, node, p, table, td, text, th } from './fixtures.js';

let editor: Editor | undefined;

function open(content: Body | string, options = {}): Editor {
  editor = new Editor({
    extensions: contentExtensions(options),
    content: typeof content === 'string' ? content : editorContent(content),
  });
  return editor;
}

function json(e: Editor): Body {
  return parseBody(e.getJSON());
}

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

/** A body using every built-in node and mark. */
const EVERYTHING: Body = doc(
  node('heading', { level: 2 }, text('Title')),
  p(
    text('plain '),
    text('bold', 'bold'),
    text(' '),
    text('both', 'bold', 'italic'),
    text(' '),
    text('s', 'strike'),
    text('u', 'underline'),
    text('c', 'code'),
    text(' '),
    text('link', link('https://example.test/a')),
    node('hardBreak'),
    text('after break')
  ),
  node('bulletList', undefined, node('listItem', undefined, p(text('one')))),
  node('orderedList', { start: 3 }, node('listItem', undefined, p(text('three')))),
  node('blockquote', undefined, p(text('quoted'))),
  node('codeBlock', { language: 'js' }, text('let a = 1;\nlet b = 2;')),
  node('horizontalRule'),
  image({ src: 'https://cdn.test/a.png', alt: 'A', title: 'T', width: 10, height: 20 })
);

function typesIn(body: Body): Set<string> {
  const types = new Set<string>();
  const walk = (n: BodyNode): void => {
    types.add(n.type);
    n.content?.forEach(walk);
  };
  walk(body);
  return types;
}

/** A body with a header row, merged cells and blocks in a cell. */
const TABLE: Body = doc(
  table(
    [th('A', { colspan: 2 }), th('B')],
    [
      td([
        p(text('one', 'bold')),
        node('bulletList', undefined, node('listItem', undefined, p(text('i')))),
      ]),
      td('two'),
      td('three'),
    ]
  )
);

describe('contentExtensions with tables', () => {
  it('round-trips a stored table with the same HTML', () => {
    const body = json(open(TABLE));
    expect(renderBody(body)).toBe(renderBody(TABLE));
  });

  it('reads a pasted table, with its header cells and spans', () => {
    const body = json(
      open(
        '<table><tr><th colspan="2">A</th></tr><tr><td>1</td><td rowspan="1">2</td></tr></table>'
      )
    );
    expect(renderBody(body)).toBe(
      '<table><tbody><tr><th colspan="2"><p>A</p></th></tr>' +
        '<tr><td><p>1</p></td><td><p>2</p></td></tr></tbody></table>'
    );
  });

  it('drops a pasted width and alignment', () => {
    const body = json(
      open(
        '<table><colgroup><col width="80"></colgroup><tr><td style="text-align: right" align="right">a</td></tr></table>'
      )
    );
    const cell = body.content[0]?.content?.[0]?.content?.[0];
    expect(cell?.attrs?.['align']).toBeNull();
    expect(cell?.attrs?.['colwidth']).toBeNull();
  });

  it.each([
    ['101', 100],
    ['20000', 100],
    ['0', 1],
    ['-3', 1],
    ['x', 1],
  ])('stores a pasted colspan and rowspan of %s as %i', (value, stored) => {
    const body = json(
      open(`<table><tr><td colspan="${value}" rowspan="${value}">a</td></tr></table>`)
    );
    const cell = body.content[0]?.content?.[0]?.content?.[0];
    expect(cell?.attrs?.['colspan']).toBe(stored);
    expect(cell?.attrs?.['rowspan']).toBe(stored);
  });

  it('caps stored spans in editorContent, as the renderer writes them', () => {
    const body = doc(
      table([td('a', { colspan: 20000, rowspan: '2' }), td('b', { colspan: 3, rowspan: 0 })])
    );
    const cells = (editorContent(body) as Body).content[0]?.content?.[0]?.content;
    expect(cells?.map((c) => c.attrs)).toEqual([
      { colspan: 100, rowspan: 1 },
      { colspan: 3, rowspan: 1 },
    ]);
    expect(body.content[0]?.content?.[0]?.content?.[0]?.attrs?.['colspan']).toBe(20000);
    expect(renderBody(json(open(body)))).toBe(renderBody(body));
  });

  it('leaves a stored column width out of editorContent, as the renderer does', () => {
    const body = doc(table([td('a', { colwidth: [80] }), td('b', { colwidth: null })]));
    const cells = (editorContent(body) as Body).content[0]?.content?.[0]?.content;
    expect(cells?.map((c) => c.attrs?.['colwidth'])).toEqual([null, null]);
    const e = open(body);
    expect(e.getHTML()).not.toContain('80');
    expect(json(e).content[0]?.content?.[0]?.content?.[0]?.attrs?.['colwidth']).toBeNull();
  });

  it('passes a table with good spans to the editor unchanged', () => {
    expect(editorContent(TABLE)).toBe(TABLE);
  });

  it('inserts a table with insertTable', () => {
    const e = open('');
    expect(e.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: true })).toBe(true);
    expect(typesIn(json(e))).toEqual(
      new Set(['doc', 'table', 'tableRow', 'tableHeader', 'tableCell', 'paragraph'])
    );
  });

  describe('turned off', () => {
    it('reads a pasted table, row or cell as its text', () => {
      for (const html of [
        '<table><tr><th>A</th><td>cell</td></tr></table>',
        '<tr><td>cell</td></tr>',
        '<td>cell</td>',
        '<th>cell</th>',
      ]) {
        const body = json(open(html, { tables: false }));
        expect([...typesIn(body)].filter((t) => t.startsWith('table'))).toEqual([]);
        expect(renderBody(body)).toContain('cell');
      }
    });

    it('leaves Tab and Shift-Tab to the rest of the editor', () => {
      const e = open('<p>a</p>', { tables: false });
      for (const shiftKey of [false, true]) {
        const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true });
        expect(() => e.view.dom.dispatchEvent(event)).not.toThrow();
        expect(() => e.view.someProp('handleKeyDown', (f) => f(e.view, event))).not.toThrow();
      }
    });

    it('has no insertTable', () => {
      const e = open('', { tables: false });
      expect('insertTable' in e.commands).toBe(false);
    });

    it('keeps a stored table, which still renders', () => {
      const body = json(open(TABLE, { tables: false }));
      expect(renderBody(body)).toBe(renderBody(TABLE));
    });
  });
});

describe('contentExtensions in an editor', () => {
  it('round-trips a body through getJSON and parseBody with the same HTML', () => {
    const body = json(open(EVERYTHING));
    expect(parseBody(body)).toEqual(body);
    expect(renderBody(body)).toBe(renderBody(EVERYTHING));
  });

  it('passes a stored body to the editor unchanged', () => {
    expect(editorContent(EVERYTHING)).toBe(EVERYTHING);
  });

  it('starts empty as one empty paragraph', () => {
    expect(json(open(''))).toEqual(doc(p()));
  });

  it('stores a new link with no target or rel', () => {
    const e = open(doc(p(text('word'))));
    e.chain().selectAll().setLink({ href: 'https://example.test' }).run();
    const marks = json(e).content[0]?.content?.[0]?.marks;
    expect(marks).toEqual([
      {
        type: 'link',
        attrs: expect.objectContaining({
          href: 'https://example.test',
          target: null,
          rel: null,
        }) as unknown,
      },
    ]);
  });

  it.each(['javascript:alert(1)', 'data:text/html,x', '//evil.test', 'page.html'])(
    'refuses to set a link to %s',
    (href) => {
      const e = open(doc(p(text('word'))));
      expect(e.chain().selectAll().setLink({ href }).run()).toBe(false);
      expect(json(e)).toEqual(doc(p(text('word'))));
    }
  );

  it('allows the links the renderer allows', () => {
    for (const href of [
      'https://x.test',
      'mailto:a@b.test',
      'tel:+15551234567',
      '/about',
      '#top',
    ]) {
      const e = open(doc(p(text('word'))));
      expect(e.chain().selectAll().setLink({ href }).run()).toBe(true);
      e.destroy();
    }
  });

  it('drops a pasted javascript: link and keeps its text', () => {
    expect(json(open('<p><a href="javascript:alert(1)">x</a></p>'))).toEqual(doc(p(text('x'))));
  });

  it('refuses to toggle a link to a URL the renderer drops', () => {
    const e = open(doc(p(text('word'))));
    expect(e.chain().selectAll().toggleLink({ href: 'javascript:alert(1)' }).run()).toBe(false);
    expect(e.chain().selectAll().toggleLink({ href: 'example.com' }).run()).toBe(false);
    expect(e.chain().selectAll().toggleLink().run()).toBe(false);
    expect(json(e)).toEqual(doc(p(text('word'))));
    expect(e.chain().selectAll().toggleLink({ href: 'https://x.test' }).run()).toBe(true);
  });

  it.each([
    ['see example.com ', 'example.com', 'https://example.com'],
    ['see www.example.com/a ', 'www.example.com/a', 'https://www.example.com/a'],
    ['mail user@example.com ', 'user@example.com', 'mailto:user@example.com'],
    ['see https://x.test/a ', 'https://x.test/a', 'https://x.test/a'],
  ])('links typed text %j', (typed, linked, href) => {
    const e = open('');
    e.commands.insertContent(typed);
    const linkedText = json(e).content[0]?.content?.find((n: BodyNode) => n.marks !== undefined);
    expect(linkedText?.text).toBe(linked);
    expect(linkedText?.marks?.[0]?.attrs?.['href']).toBe(href);
  });

  it.each(['see javascript:alert(1) ', 'see ftp://x.test/a '])(
    'does not link typed text with a scheme the renderer drops: %j',
    (typed) => {
      const e = open('');
      e.commands.insertContent(typed);
      expect(json(e).content[0]?.content?.every((n: BodyNode) => n.marks === undefined)).toBe(true);
    }
  );

  it('links a pasted bare domain with https', () => {
    const e = open(doc(p()));
    e.view.pasteText('example.com');
    expect(json(e).content[0]?.content?.[0]?.marks?.[0]?.attrs?.['href']).toBe(
      'https://example.com'
    );
  });

  it('keeps only href, target and rel from a pasted link', () => {
    const body = json(
      open(
        '<p><a href="https://x.test" title="T" class="c" target="_blank" rel="nofollow">x</a></p>'
      )
    );
    expect(body.content[0]?.content?.[0]?.marks?.[0]?.attrs).toEqual({
      href: 'https://x.test',
      target: '_blank',
      rel: 'nofollow',
    });
  });

  it('shows a stored link the renderer drops with no href', () => {
    const html = open(doc(p(text('x', link('javascript:alert(1)'))))).getHTML();
    expect(html).not.toContain('javascript');
    expect(open(doc(p(text('x', link('example.com'))))).getHTML()).toContain('href=""');
  });

  it.each([
    ['language-TypeScript', 'typescript'],
    ['hljs language-C++', 'c++'],
    ['language-x_y', null],
    ['plain', null],
  ])('stores a pasted code block class %j as language %j', (className, language) => {
    const body = json(open(`<pre><code class="${className}">x</code></pre>`));
    expect(body.content[0]?.attrs?.['language'] ?? null).toBe(language);
  });

  it('judges toggleLink with no href by the selection the chain moved to', () => {
    const linked = doc(p(text('word', link('https://x.test')), text(' plain')));
    const inLink = open(linked);
    inLink.commands.setTextSelection(2);
    const before = json(inLink);
    expect(inLink.chain().setTextSelection({ from: 6, to: 11 }).toggleLink().run()).toBe(false);
    expect(json(inLink)).toEqual(before);
    const inPlain = open(linked);
    inPlain.commands.setTextSelection(9);
    expect(inPlain.chain().setTextSelection({ from: 1, to: 5 }).toggleLink().run()).toBe(true);
    expect(json(inPlain)).toEqual(doc(p(text('word plain'))));
  });

  it('removes a link with toggleLink and no href', () => {
    const e = open(doc(p(text('word', link('https://x.test')))));
    expect(e.chain().selectAll().toggleLink().run()).toBe(true);
    expect(json(e)).toEqual(doc(p(text('word'))));
  });

  it('corrects a code block language set by a command', () => {
    const e = open(doc(p(text('x'))));
    e.commands.setCodeBlock({ language: 'TypeScript' });
    expect(json(e).content[0]?.attrs?.['language']).toBe('typescript');
    e.commands.updateAttributes('codeBlock', { language: '"><img src=x>' });
    expect(json(e).content[0]?.attrs?.['language']).toBe(null);
  });

  it('corrects the language of a code block pasted from VS Code', () => {
    const e = open(doc(p()));
    const data: Record<string, string> = {
      'text/plain': 'let a = 1;',
      'vscode-editor-data': JSON.stringify({ mode: 'TypeScript' }),
    };
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { getData: (type: string) => data[type] ?? '', types: Object.keys(data), files: [] },
    });
    e.view.dom.dispatchEvent(event);
    const block = json(e).content.find((n: BodyNode) => n.type === 'codeBlock');
    expect(block?.attrs?.['language']).toBe('typescript');
  });

  it('shows a stored code block language the renderer drops with no class', () => {
    const body = doc(node('codeBlock', { language: 'TypeScript' }, text('x')));
    expect(open(body).getHTML()).toBe('<pre><code>x</code></pre>');
    expect(renderBody(body)).toBe('<pre><code>x</code></pre>');
  });

  it('shows a stored heading outside the range at the level the renderer writes', () => {
    const e = open(doc(node('heading', { level: 6 }, text('H'))));
    expect(e.getHTML()).toBe('<h4>H</h4>');
    expect(open(doc(node('heading', { level: 1 }, text('H')))).getHTML()).toBe('<h2>H</h2>');
  });

  it.each([
    ['<h1>H</h1>', 2],
    ['<h2>H</h2>', 2],
    ['<h3>H</h3>', 3],
    ['<h5>H</h5>', 4],
    ['<h6>H</h6>', 4],
  ])('parses pasted %s to level %i', (html, level) => {
    expect(json(open(html))).toEqual(doc(node('heading', { level }, text('H'))));
  });

  it('takes another heading range', () => {
    expect(json(open('<h1>H</h1><h6>I</h6>', { headings: { min: 1, max: 3 } }))).toEqual(
      doc(node('heading', { level: 1 }, text('H')), node('heading', { level: 3 }, text('I')))
    );
  });

  it('refuses a bad heading range', () => {
    expect(() => contentExtensions({ headings: { min: 4, max: 2 } })).toThrow(RangeError);
  });

  it('keeps pasted images with an absolute URL only', () => {
    const body = json(
      open(
        '<img src="https://cdn.test/a.png"><img src="/a.png"><img src="data:image/png;base64,AAAA">'
      )
    );
    expect(body.content.map((n: BodyNode) => n.attrs?.['src'])).toEqual(['https://cdn.test/a.png']);
  });

  it('inserts images with setImage only for an absolute URL', () => {
    const e = open('');
    expect(e.commands.setImage({ src: '/a.png' })).toBe(false);
    expect(e.commands.setImage({ src: 'javascript:alert(1)' })).toBe(false);
    expect(e.commands.setImage({ src: 'https://cdn.test/a.png', alt: 'A' })).toBe(true);
    expect(json(e).content.some((n: BodyNode) => n.type === 'image')).toBe(true);
  });

  it('leaves out task lists and other types the renderer does not know', () => {
    const e = open(
      '<ul data-type="taskList"><li>t</li></ul><details><summary>s</summary>d</details>'
    );
    expect([...typesIn(json(e))].filter((t) => /task|details/i.test(t))).toEqual([]);
  });

  it('adds a placeholder only when asked', () => {
    const names = (options: object) => contentExtensions(options).map((x) => x.name);
    expect(names({})).not.toContain('placeholder');
    expect(names({ placeholder: 'Write…' })).toContain('placeholder');
  });

  it('adds your own extensions after the built-in ones', () => {
    const Callout = Node.create({
      name: 'callout',
      group: 'block',
      content: 'paragraph+',
      parseHTML: () => [{ tag: 'aside' }],
      renderHTML: () => ['aside', 0],
    });
    const extensions = contentExtensions({ extra: [Callout] });
    expect(extensions.at(-1)).toBe(Callout);
    editor = new Editor({ extensions, content: '<aside><p>note</p></aside>' });
    const body = json(editor);
    expect(body).toEqual(doc(node('callout', undefined, p(text('note')))));
    expect(renderBody(body, { nodes: { callout: (_n, c) => `<aside>${c()}</aside>` } })).toBe(
      '<aside><p>note</p></aside>'
    );
  });
});
