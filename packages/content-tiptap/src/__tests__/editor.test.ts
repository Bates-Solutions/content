// @vitest-environment happy-dom
import type { Body, BodyNode } from '@bates-solutions/content-core';
import { Editor, Node } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { contentExtensions, editorContent, parseBody, renderBody } from '../index.js';
import { doc, image, link, node, p, text } from './fixtures.js';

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

  it('leaves out tables and other types the renderer does not know', () => {
    const e = open('<table><tr><td>cell</td></tr></table><ul data-type="taskList"><li>t</li></ul>');
    const types = new Set<string>();
    const walk = (n: BodyNode): void => {
      types.add(n.type);
      n.content?.forEach(walk);
    };
    walk(json(e));
    expect([...types].filter((t) => /table|task/i.test(t))).toEqual([]);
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
