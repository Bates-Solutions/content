// @vitest-environment happy-dom
import type { Body, BodyNode } from '@bates-solutions/content-core';
import { Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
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

// happy-dom never loads iframe pages and logs each one it skips to Node's own
// console. Not loading them is the behaviour wanted here, so only that message
// is silenced.
beforeAll(() => {
  const error = nodeConsole.error.bind(nodeConsole);
  vi.spyOn(nodeConsole, 'error').mockImplementation((...args: unknown[]) => {
    if (!String(args[0]).includes('Iframe page loading is disabled')) error(...args);
  });
});

/** Sets attributes on the first node of a type, as an app's own control would. */
function setAttrs(e: Editor, type: string, attrs: Record<string, unknown>): void {
  let at = -1;
  e.state.doc.descendants((n, pos) => {
    if (at < 0 && n.type.name === type) at = pos;
    return at < 0;
  });
  e.chain().setNodeSelection(at).updateAttributes(type, attrs).run();
}

const video = (e: Editor): HTMLVideoElement => {
  const element = e.view.dom.querySelector('video');
  if (element === null) throw new Error('no video in the editor');
  return element;
};

const VIDEO = { src: 'https://cdn.test/v.mp4', muted: true, playsinline: true };

describe('the video in the editor', () => {
  it('is muted when the block is', () => {
    const e = open(doc(node('video', VIDEO)));
    expect(video(e).muted).toBe(true);
    expect(video(e).defaultMuted).toBe(true);
  });

  it('plays with sound when the block is not muted', () => {
    const e = open(doc(node('video', { ...VIDEO, muted: false })));
    expect(video(e).muted).toBe(false);
    expect(video(e).defaultMuted).toBe(false);
  });

  it('follows the block when it is muted or unmuted', () => {
    const e = open(doc(node('video', VIDEO), p(text('after'))));
    setAttrs(e, 'video', { muted: false });
    expect(video(e).muted).toBe(false);
    setAttrs(e, 'video', { muted: true });
    expect(video(e).muted).toBe(true);
  });

  it('shows a new source when the block changes', () => {
    const e = open(doc(node('video', VIDEO)));
    setAttrs(e, 'video', { src: 'https://cdn.test/w.mp4' });
    expect(video(e).getAttribute('src')).toBe('https://cdn.test/w.mp4');
    expect(video(e).muted).toBe(true);
  });

  it('shows a block the renderer drops as a placeholder', () => {
    const e = open(doc(node('video', VIDEO)));
    setAttrs(e, 'video', { src: 'http://cdn.test/v.mp4' });
    expect(e.view.dom.querySelector('video')).toBeNull();
    expect(e.view.dom.querySelector('[data-dropped="video"]')).not.toBeNull();
  });

  it('leaves getHTML as the renderer writes it', () => {
    const body = doc(node('video', VIDEO));
    const e = open(body);
    expect(e.getHTML()).toBe(
      '<video src="https://cdn.test/v.mp4" controls="" muted="" playsinline=""></video>'
    );
    expect(renderBody(json(e))).toBe(renderBody(body));
  });
});

const YOUTUBE = 'https://youtu.be/dQw4w9WgXcQ';
const VIMEO = 'https://vimeo.com/76979871';

/** The embeds in the document, as provider and id. */
const embeds = (e: Editor): { provider: unknown; id: unknown }[] =>
  blocks(e)
    .filter((b) => b.type === 'embed')
    .map((b) => ({ provider: b.attrs?.['provider'], id: b.attrs?.['id'] }));

/** Every link href in the document. */
function links(e: Editor): string[] {
  const found: string[] = [];
  e.state.doc.descendants((n) => {
    for (const mark of n.marks) {
      if (mark.type.name === 'link') found.push(String(mark.attrs['href']));
    }
  });
  return found;
}

describe('pasting a video URL', () => {
  it.each([
    [YOUTUBE, { provider: 'youtube', id: 'dQw4w9WgXcQ' }],
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', { provider: 'youtube', id: 'dQw4w9WgXcQ' }],
    [VIMEO, { provider: 'vimeo', id: '76979871' }],
    [`  ${VIMEO}\n`, { provider: 'vimeo', id: '76979871' }],
    [`${YOUTUBE}?si=abc`, { provider: 'youtube', id: 'dQw4w9WgXcQ' }],
  ])('inserts an embed for %j', (url, ref) => {
    const e = open(doc(p()));
    e.view.pasteText(url);
    expect(embeds(e)).toEqual([ref]);
    expect(links(e)).toEqual([]);
  });

  it('inserts the embed where the cursor is, splitting the paragraph', () => {
    const e = open(doc(p(text('before after'))));
    e.commands.setTextSelection(8);
    e.view.pasteText(YOUTUBE);
    expect(blocks(e).map((b) => b.type)).toEqual(['paragraph', 'embed', 'paragraph']);
    expect(e.getText()).toContain('before');
    expect(e.getText()).toContain('after');
  });

  it('inserts an embed for pasted HTML whose text is the URL', () => {
    const e = open(doc(p()));
    e.view.pasteHTML(`<a href="${YOUTUBE}">${YOUTUBE}</a>`);
    expect(embeds(e)).toEqual([{ provider: 'youtube', id: 'dQw4w9WgXcQ' }]);
  });

  it.each([
    ['a playlist', 'https://www.youtube.com/playlist?list=PL123'],
    ['an unlisted Vimeo video', 'https://vimeo.com/76979871/abcdef1234'],
    ['an unknown host', 'https://videos.test/watch?v=dQw4w9WgXcQ'],
    ['a lookalike host', 'https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ'],
  ])('pastes %s as a link', (_name, url) => {
    const e = open(doc(p()));
    e.view.pasteText(url);
    expect(embeds(e)).toEqual([]);
    expect(links(e)).toEqual([url]);
  });

  it.each([
    ['text before', `watch ${YOUTUBE}`],
    ['text after', `${YOUTUBE}?si=abc check this out`],
    ['text after a query', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5 great talk'],
    ['text after a bare question mark', `${VIMEO}? see this`],
    ['a second line', `${YOUTUBE}\nsee above`],
    ['two URLs', `${YOUTUBE} ${VIMEO}`],
    ['a tab and text', `${YOUTUBE}\tsee this`],
    ['a non-breaking space and text', `${YOUTUBE}\u00a0see this`],
  ])('pastes a URL with %s as text, keeping all of it', (_name, pasted) => {
    const e = open(doc(p()));
    e.view.pasteText(pasted);
    expect(embeds(e)).toEqual([]);
    expect(e.getText().replace(/\s+/g, ' ').trim()).toBe(pasted.replace(/\s+/g, ' '));
  });

  it.each([
    [
      'an image',
      `<p><img src="https://cdn.test/a.png" alt="A"></p><p><a href="${YOUTUBE}">${YOUTUBE}</a></p>`,
    ],
    ['a figure', `<figure><img src="https://cdn.test/a.png" alt="A"></figure><p>${YOUTUBE}</p>`],
    [
      'an image in a quote',
      `<blockquote><p><img src="https://cdn.test/a.png" alt="A"></p></blockquote><p>${YOUTUBE}</p>`,
    ],
  ])('keeps %s pasted with a video link, making no embed', (_name, html) => {
    const e = open(doc(p()));
    e.view.pasteHTML(html);
    expect(embeds(e)).toEqual([]);
    expect(e.state.doc.textContent).toContain(YOUTUBE);
    let image = false;
    e.state.doc.descendants((n) => {
      if (n.type.name === 'image' || n.type.name === 'figure') image = true;
    });
    expect(image).toBe(true);
  });

  it('inserts an embed for pasted HTML with a line break after the URL', () => {
    const e = open(doc(p()));
    e.view.pasteHTML(`<span>${YOUTUBE}<br></span>`);
    expect(embeds(e)).toEqual([{ provider: 'youtube', id: 'dQw4w9WgXcQ' }]);
  });

  it('pastes HTML with text after a line break as text', () => {
    const e = open(doc(p()));
    e.view.pasteHTML(`<span>${YOUTUBE}<br>see this</span>`);
    expect(embeds(e)).toEqual([]);
    expect(e.state.doc.textContent).toContain('see this');
  });

  it('reads the clipboard text when the paste has one', () => {
    const e = open(doc(p()));
    const event = {
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? YOUTUBE : '') },
    } as unknown as ClipboardEvent;
    const handled = e.view.someProp('handlePaste', (handle) => handle(e.view, event, Slice.empty));
    expect(handled).toBe(true);
    expect(embeds(e)).toEqual([{ provider: 'youtube', id: 'dQw4w9WgXcQ' }]);
  });

  it('links selected text instead of replacing it', () => {
    const e = open(doc(p(text('our first market'))));
    e.commands.setTextSelection({ from: 1, to: 17 });
    e.view.pasteText(YOUTUBE);
    expect(embeds(e)).toEqual([]);
    expect(e.getText()).toBe('our first market');
    expect(links(e)).toEqual([YOUTUBE]);
  });

  it('pastes over a selected block as a link, not an embed', () => {
    const e = open(doc(node('video', VIDEO), p(text('after'))));
    e.commands.setNodeSelection(0);
    e.view.pasteText(YOUTUBE);
    expect(embeds(e)).toEqual([]);
    expect(links(e)).toEqual([YOUTUBE]);
  });

  it('keeps a URL pasted in a code block as text', () => {
    const e = open(doc(node('codeBlock', { language: null }, text('x'))));
    e.commands.setTextSelection(2);
    e.view.pasteText(YOUTUBE);
    expect(embeds(e)).toEqual([]);
    expect(e.state.doc.firstChild?.type.name).toBe('codeBlock');
    expect(e.state.doc.firstChild?.textContent).toBe(`x${YOUTUBE}`);
  });

  it('keeps a stored embed in stored form when the block is off', () => {
    const e = open(doc(node('embed', { provider: 'youtube', id: 'dQw4w9WgXcQ' })), {
      embeds: false,
    });
    setAttrs(e, 'embed', { title: 42, width: 'wide' });
    expect(blocks(e)[0]?.attrs).toEqual({
      provider: 'youtube',
      id: 'dQw4w9WgXcQ',
      title: null,
      width: null,
      height: null,
    });
  });

  it('pastes a link when the embed block is off', () => {
    const e = open(doc(p()), { embeds: false });
    e.view.pasteText(YOUTUBE);
    expect(embeds(e)).toEqual([]);
    expect(links(e)).toEqual([YOUTUBE]);
  });

  it('takes host embed providers', () => {
    const clips: EmbedProvider = {
      name: 'clips',
      match: (url) => /^https:\/\/clips\.test\/(?:embed\/)?(\w+)$/.exec(url)?.[1],
      src: (id) => `https://clips.test/embed/${id}`,
    };
    const e = open(doc(p()), { embeds: [clips] });
    e.view.pasteText('https://clips.test/abc');
    expect(embeds(e)).toEqual([{ provider: 'clips', id: 'abc' }]);
  });
});
