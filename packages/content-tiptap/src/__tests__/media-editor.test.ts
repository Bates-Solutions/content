// @vitest-environment happy-dom
import type { Body, BodyNode } from '@bates-solutions/content-core';
import { Editor, Extension } from '@tiptap/core';
import nodeConsole from 'node:console';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  contentExtensions,
  editorContent,
  parseBody,
  renderBody,
  type ContentExtensionsOptions,
  type EmbedProvider,
} from '../index.js';
import { doc, node, p, text } from './fixtures.js';

let editor: Editor | undefined;

function open(content: Body | string, options: ContentExtensionsOptions = {}): Editor {
  editor = new Editor({
    extensions: contentExtensions(options),
    content: typeof content === 'string' ? content : editorContent(content),
  });
  return editor;
}

const json = (e: Editor): Body => parseBody(e.getJSON());
const blocks = (e: Editor): BodyNode[] => json(e).content;

afterEach(() => {
  editor?.destroy();
  editor = undefined;
});

// happy-dom never loads iframe pages and logs each one it skips to the console
// it was given, Node's own rather than the test's. Not loading them is the
// behaviour wanted here, so only that message is silenced.
beforeAll(() => {
  const error = nodeConsole.error.bind(nodeConsole);
  vi.spyOn(nodeConsole, 'error').mockImplementation((...args: unknown[]) => {
    if (!String(args[0]).includes('Iframe page loading is disabled')) error(...args);
  });
});

const FIGURE = {
  src: 'https://cdn.test/a.png',
  alt: 'A',
  width: 640,
  height: 480,
  caption: 'Cap',
};
const VIDEO = {
  src: 'https://cdn.test/v.mp4',
  poster: 'https://cdn.test/p.jpg',
  width: 1280,
  height: 720,
  muted: true,
  loop: true,
  playsinline: true,
  autoplay: true,
};
const EMBED = { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'T', width: 560, height: 315 };

const MEDIA: Body = doc(
  node('figure', FIGURE),
  node('video', VIDEO),
  node('embed', EMBED),
  p(text('after'))
);

describe('media blocks in the editor', () => {
  it('round-trips through getJSON and parseBody with the same HTML', () => {
    const body = json(open(MEDIA));
    expect(body).toEqual(MEDIA);
    expect(renderBody(body)).toBe(renderBody(MEDIA));
  });

  it('reads back the HTML the renderer writes', () => {
    expect(json(open(renderBody(MEDIA, { imageLoading: 'auto' })))).toEqual(MEDIA);
  });

  it('reads a pasted video with a source element', () => {
    const e = open('<video controls muted><source src="https://cdn.test/v.mp4"></video>');
    expect(blocks(e)[0]).toEqual(
      node('video', {
        ...VIDEO,
        poster: null,
        width: null,
        height: null,
        loop: false,
        playsinline: false,
        autoplay: false,
      })
    );
  });

  it('reads a pasted YouTube iframe as an embed with its id', () => {
    const e = open('<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?si=x"></iframe>');
    expect(blocks(e)[0]).toEqual(
      node('embed', {
        provider: 'youtube',
        id: 'dQw4w9WgXcQ',
        title: null,
        width: null,
        height: null,
      })
    );
  });

  it.each([
    ['an iframe from another site', '<iframe src="https://evil.test/embed/x"></iframe>'],
    ['a lookalike host', '<iframe src="https://youtube.com.evil.test/embed/dQw4w9WgXcQ"></iframe>'],
    ['a javascript: iframe', '<iframe src="javascript:alert(1)"></iframe>'],
    ['an http video', '<video src="http://cdn.test/v.mp4"></video>'],
    ['a video with no source', '<video controls></video>'],
  ])('leaves out %s', (_label, html) => {
    const e = open(`${html}<p>x</p>`);
    expect(JSON.stringify(json(e))).not.toMatch(/embed|video|evil/);
  });

  it('reads a pasted figure without a usable image as its parts', () => {
    const e = open('<figure><img src="/a.png"><figcaption>Cap</figcaption></figure>');
    expect(blocks(e).map((b) => b.type)).not.toContain('figure');
    expect(JSON.stringify(json(e))).toContain('Cap');
    expect(JSON.stringify(json(e))).not.toContain('/a.png');
  });

  it('stores a pasted figure in stored form', () => {
    const e = open(
      '<figure><img src=" https://cdn.test/a.png " width="abc" alt="A"><figcaption>  </figcaption></figure>'
    );
    expect(blocks(e)[0]).toEqual(
      node('figure', {
        src: 'https://cdn.test/a.png',
        alt: 'A',
        width: null,
        height: null,
        caption: null,
      })
    );
  });

  it('stores a pasted caption with its whitespace collapsed', () => {
    const e = open(
      '<figure>\n  <img src="https://cdn.test/a.png">\n  <figcaption>\n    The first\n    batch\n  </figcaption>\n</figure>'
    );
    expect(blocks(e)[0]?.attrs?.['caption']).toBe('The first batch');
  });

  it.each([
    [
      'a gallery of two figures',
      '<figure><figure><img src="https://cdn.test/1.png"></figure><figure><img src="https://cdn.test/2.png"></figure><figcaption>Both</figcaption></figure>',
    ],
    [
      'two images',
      '<figure><img src="https://cdn.test/1.png"><img src="https://cdn.test/2.png"><figcaption>Both</figcaption></figure>',
    ],
  ])('keeps every image in %s', (_label, html) => {
    const stored = JSON.stringify(json(open(html)));
    expect(stored).toContain('https://cdn.test/1.png');
    expect(stored).toContain('https://cdn.test/2.png');
    expect(stored).toContain('Both');
  });

  it.each([
    ['a paragraph', '<figure><img src="https://cdn.test/a.png"><p>Body text</p></figure>'],
    [
      'loose text',
      '<figure><img src="https://cdn.test/a.png">Body text<figcaption>Cap</figcaption></figure>',
    ],
  ])('keeps the text in a figure that holds %s', (_label, html) => {
    const stored = JSON.stringify(json(open(html)));
    expect(stored).toContain('https://cdn.test/a.png');
    expect(stored).toContain('Body text');
  });

  it('reads the first https source of a pasted video', () => {
    const e = open(
      '<video><source src="http://cdn.test/v.mp4"><source src="https://cdn.test/v.webm"></video>'
    );
    expect(blocks(e)[0]?.attrs?.['src']).toBe('https://cdn.test/v.webm');
  });

  it('reads back an untitled embed as untitled', () => {
    const untitled = doc(node('embed', { ...EMBED, title: null }));
    const html = renderBody(untitled);
    expect(html).toContain('title="YouTube video"');
    expect(json(open(html))).toEqual(untitled);
  });

  it('turns off autoplay on a pasted video with sound', () => {
    const e = open('<video src="https://cdn.test/v.mp4" autoplay></video>');
    expect(blocks(e)[0]?.attrs?.['autoplay']).toBe(false);
  });
});

describe('insert commands', () => {
  it('setFigure inserts a figure', () => {
    const e = open(doc(p()));
    expect(e.commands.setFigure({ src: 'https://cdn.test/a.png', caption: 'Cap' })).toBe(true);
    expect(blocks(e)).toContainEqual(
      node('figure', {
        src: 'https://cdn.test/a.png',
        alt: null,
        width: null,
        height: null,
        caption: 'Cap',
      })
    );
  });

  it('setVideo inserts a video, never autoplaying with sound', () => {
    const e = open(doc(p()));
    expect(e.commands.setVideo({ src: 'https://cdn.test/v.mp4', autoplay: true })).toBe(true);
    const stored = blocks(e).find((b) => b.type === 'video');
    expect(stored?.attrs).toMatchObject({ src: 'https://cdn.test/v.mp4', autoplay: false });
  });

  it('setEmbed and setEmbedFromUrl insert an embed', () => {
    const e = open(doc(p()));
    expect(e.commands.setEmbed({ provider: 'vimeo', id: '76979871' })).toBe(true);
    // The new block is selected, so move past it before inserting the next.
    e.commands.setTextSelection(e.state.doc.content.size);
    expect(e.commands.setEmbedFromUrl('https://youtu.be/dQw4w9WgXcQ', { title: 'Song' })).toBe(
      true
    );
    const embeds = blocks(e).filter((b) => b.type === 'embed');
    expect(embeds.map((b) => b.attrs)).toEqual([
      { provider: 'vimeo', id: '76979871', title: null, width: null, height: null },
      { provider: 'youtube', id: 'dQw4w9WgXcQ', title: 'Song', width: null, height: null },
    ]);
  });

  it.each([
    ['setFigure with a relative src', (e: Editor) => e.commands.setFigure({ src: '/a.png' })],
    [
      'setVideo with an http src',
      (e: Editor) => e.commands.setVideo({ src: 'http://cdn.test/v.mp4' }),
    ],
    [
      'setEmbed with an unknown provider',
      (e: Editor) => e.commands.setEmbed({ provider: 'evil', id: 'x' }),
    ],
    [
      'setEmbed with a bad id',
      (e: Editor) => e.commands.setEmbed({ provider: 'youtube', id: '../x' }),
    ],
    [
      'setEmbedFromUrl with an unlisted Vimeo link',
      (e: Editor) => e.commands.setEmbedFromUrl('https://vimeo.com/76979871/abcdef1234'),
    ],
    [
      'setEmbedFromUrl with a playlist',
      (e: Editor) =>
        e.commands.setEmbedFromUrl('https://www.youtube.com/embed/videoseries?list=PL1234567890'),
    ],
    [
      'setEmbedFromUrl with a lookalike',
      (e: Editor) =>
        e.commands.setEmbedFromUrl('https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ'),
    ],
  ])('refuses %s', (_label, run) => {
    const e = open(doc(p(text('x'))));
    expect(run(e)).toBe(false);
    expect(json(e)).toEqual(doc(p(text('x'))));
  });
});

describe('the normaliser', () => {
  /** Selects the first block of a type and updates its attributes, as a host toolbar would. */
  function update(e: Editor, type: string, attrs: Record<string, unknown>): void {
    let at = -1;
    e.state.doc.descendants((n, pos) => {
      if (at < 0 && n.type.name === type) at = pos;
      return at < 0;
    });
    e.chain().setNodeSelection(at).updateAttributes(type, attrs).run();
  }

  it('keeps a figure given a bad src by updateAttributes, which the renderer leaves out', () => {
    const e = open(MEDIA);
    update(e, 'figure', { src: 'javascript:alert(1)' });
    expect(blocks(e).map((b) => b.type)).toEqual(['figure', 'video', 'embed', 'paragraph']);
    expect(blocks(e)[0]?.attrs?.['src']).toBe('javascript:alert(1)');
    expect(e.getHTML()).toContain('<div data-dropped="figure"></div>');
    expect(renderBody(json(e))).not.toContain('javascript');
  });

  it('corrects a video set to autoplay with sound', () => {
    const e = open(MEDIA);
    update(e, 'video', { muted: false });
    expect(blocks(e)[1]?.attrs).toMatchObject({ muted: false, autoplay: false });
  });

  it('keeps an embed moved to an unknown provider, which the renderer leaves out', () => {
    const e = open(MEDIA);
    update(e, 'embed', { provider: 'evil' });
    expect(blocks(e)[2]).toEqual(node('embed', { ...EMBED, provider: 'evil' }));
    expect(renderBody(json(e))).not.toContain('<iframe');
  });

  it('corrects a bad size and a blank caption', () => {
    const e = open(MEDIA);
    update(e, 'figure', { width: 'wide', caption: ' ' });
    expect(blocks(e)[0]?.attrs).toMatchObject({ width: null, caption: null });
  });

  it('corrects raw JSON inserted with insertContent', () => {
    const e = open(doc(p(text('x'))));
    e.commands.insertContent([
      { type: 'video', attrs: { src: ' https://cdn.test/v.mp4', autoplay: true } },
      { type: 'embed', attrs: { provider: 'youtube', id: 'nope' } },
    ]);
    const stored = blocks(e);
    expect(stored.find((b) => b.type === 'embed')?.attrs).toMatchObject({ id: 'nope' });
    expect(renderBody(json(e))).not.toContain('<iframe');
    expect(stored.find((b) => b.type === 'video')?.attrs).toMatchObject({
      src: 'https://cdn.test/v.mp4',
      autoplay: false,
    });
  });

  it('keeps an embed from a provider this editor lacks through later changes', () => {
    const clip = { provider: 'clips', id: 'abc', title: null, width: null, height: null };
    const e = open(doc(node('embed', clip), p(text('a'))));
    e.commands.setContent(editorContent(doc(node('embed', clip), p(text('b')))));
    e.commands.insertContentAt(e.state.doc.content.size, { type: 'paragraph' });
    expect(blocks(e)[0]).toEqual(node('embed', clip));
  });

  it("keeps other extensions' attributes when it corrects a block", () => {
    const BlockIds = Extension.create({
      name: 'blockIds',
      addGlobalAttributes: () => [{ types: ['video'], attributes: { blockId: { default: null } } }],
    });
    const e = open(doc(node('video', { ...VIDEO, blockId: 'v1' })), { extra: [BlockIds] });
    update(e, 'video', { muted: false });
    expect(e.getJSON().content[0]?.attrs).toMatchObject({ blockId: 'v1', autoplay: false });
  });

  it('undoes a correction with the change that caused it', () => {
    const e = open(MEDIA);
    update(e, 'video', { muted: false });
    expect(blocks(e)[1]?.attrs).toMatchObject({ autoplay: false });
    e.commands.undo();
    expect(json(e)).toEqual(MEDIA);
  });

  it('leaves a document in stored form alone', () => {
    const e = open(MEDIA);
    e.commands.insertContentAt(e.state.doc.content.size, { type: 'paragraph' });
    expect(blocks(e).slice(0, 3)).toEqual(MEDIA.content.slice(0, 3));
  });
});

describe('a stored block the renderer drops', () => {
  it('is kept, shown as an empty placeholder, when the document changes', () => {
    const e = open(doc(node('embed', { provider: 'evil', id: 'x' }), p(text('a'))));
    expect(e.getHTML()).toBe('<div data-dropped="embed"></div><p>a</p>');
    e.commands.insertContentAt(e.state.doc.content.size, { type: 'paragraph' });
    expect(blocks(e).map((b) => b.type)).toEqual(['embed', 'paragraph', 'paragraph']);
    expect(e.getHTML()).toContain('<div data-dropped="embed"></div>');
  });
});

describe('contentExtensions media options', () => {
  const names = (options: ContentExtensionsOptions): string[] =>
    contentExtensions(options).map((extension) => extension.name);

  it('includes all three by default', () => {
    expect(names({})).toEqual(expect.arrayContaining(['figure', 'video', 'embed']));
  });

  it.each([
    ['figure', { figure: false }, 'setFigure', FIGURE],
    ['video', { video: false }, 'setVideo', VIDEO],
    ['embed', { embeds: false }, 'setEmbed', EMBED],
  ] as const)(
    'keeps a stored %s when switched off, with no insert command',
    (type, options, command, attrs) => {
      const body = doc(p(text('keep me')), node(type, attrs), p(text('and me')));
      const e = open(body, options);
      e.commands.insertContentAt(e.state.doc.content.size, { type: 'paragraph' });
      expect(blocks(e).slice(0, 3)).toEqual(body.content);
      expect(command in e.commands).toBe(false);
    }
  );

  it('drops pasted media when the block is off', () => {
    const e = open('<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe><p>x</p>', {
      embeds: false,
    });
    expect(blocks(e).map((b) => b.type)).toEqual(['paragraph']);
  });

  it('takes host embed providers', () => {
    const clips: EmbedProvider = {
      name: 'clips',
      match: (url) => /^https:\/\/clips\.test\/(?:embed\/)?(\w+)$/.exec(url)?.[1],
      src: (id) => `https://clips.test/embed/${id}`,
    };
    const e = open(doc(p()), { embeds: [clips] });
    expect(e.commands.setEmbedFromUrl('https://clips.test/abc')).toBe(true);
    const html = renderBody(json(e), { embeds: [clips] });
    expect(html).toContain('src="https://clips.test/embed/abc"');
    expect(json(open(html, { embeds: [clips] })).content.some((b) => b.type === 'embed')).toBe(
      true
    );
  });
});
