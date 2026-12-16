import type { BodyNode } from '@bates-solutions/content-core';
import { describe, expect, it } from 'vitest';
import {
  VIMEO,
  YOUTUBE,
  bodyText,
  embedFromUrl,
  renderBody,
  type EmbedProvider,
  type RenderOptions,
} from '../render/index.js';
import { doc, node, p, text } from './fixtures.js';

const render = (block: BodyNode, options: RenderOptions = {}): string =>
  renderBody(doc(block), options);

const figure = (attrs: Record<string, unknown>): BodyNode => node('figure', attrs);
const video = (attrs: Record<string, unknown>): BodyNode => node('video', attrs);
const embed = (attrs: Record<string, unknown>): BodyNode => node('embed', attrs);

const IFRAME_TAIL =
  ' loading="lazy" referrerpolicy="strict-origin-when-cross-origin"' +
  ' allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"' +
  ' allowfullscreen></iframe>';

describe('figure', () => {
  it('renders an image with a caption', () => {
    expect(
      render(
        figure({
          src: 'https://cdn.test/a.png',
          alt: 'A',
          width: 640,
          height: '480',
          caption: 'Cap',
        })
      )
    ).toBe(
      '<figure><img src="https://cdn.test/a.png" alt="A" width="640" height="480" loading="lazy">' +
        '<figcaption>Cap</figcaption></figure>'
    );
  });

  it('leaves out an empty or blank caption, keeps an empty alt', () => {
    for (const caption of [undefined, null, '', '  ', '\u00a0', ' \u00a0\n', 3]) {
      expect(render(figure({ src: 'https://cdn.test/a.png', alt: '', caption }))).toBe(
        '<figure><img src="https://cdn.test/a.png" alt="" loading="lazy"></figure>'
      );
    }
  });

  it('follows imageLoading', () => {
    expect(render(figure({ src: 'https://cdn.test/a.png' }), { imageLoading: 'auto' })).toBe(
      '<figure><img src="https://cdn.test/a.png"></figure>'
    );
  });

  it('keeps a non-breaking space in a caption', () => {
    const caption = '\u00a0Prix\u00a0: 10\u00a0kg\u00a0';
    expect(render(figure({ src: 'https://cdn.test/a.png', caption: ` ${caption}\n` }))).toContain(
      `<figcaption>${caption}</figcaption>`
    );
  });

  it('escapes the caption and alt', () => {
    expect(
      render(figure({ src: 'https://cdn.test/a.png', alt: '"><b>', caption: '<script>&</script>' }))
    ).toBe(
      '<figure><img src="https://cdn.test/a.png" alt="&quot;&gt;&lt;b&gt;" loading="lazy">' +
        '<figcaption>&lt;script&gt;&amp;&lt;/script&gt;</figcaption></figure>'
    );
  });

  it.each([undefined, '', '/a.png', 'data:image/png;base64,AA', 'javascript:alert(1)', 42])(
    'drops a figure whose src is %j',
    (src) => {
      expect(render(figure({ src, caption: 'kept?' }))).toBe('');
    }
  );

  it('drops a bad width or height and keeps the figure', () => {
    expect(render(figure({ src: 'https://cdn.test/a.png', width: -1, height: '1e3' }))).toBe(
      '<figure><img src="https://cdn.test/a.png" loading="lazy"></figure>'
    );
  });

  it('collapses whitespace in the caption', () => {
    expect(
      render(figure({ src: 'https://cdn.test/a.png', caption: '\n    The first\n    batch\n  ' }))
    ).toBe(
      '<figure><img src="https://cdn.test/a.png" loading="lazy"><figcaption>The first batch</figcaption></figure>'
    );
  });

  it('drops an alt that is not text', () => {
    expect(render(figure({ src: 'https://cdn.test/a.png', alt: 42 }))).toBe(
      '<figure><img src="https://cdn.test/a.png" loading="lazy"></figure>'
    );
  });

  it('drops a figure with no attributes', () => {
    expect(render(node('figure'))).toBe('');
  });
});

describe('video', () => {
  it('renders a self-hosted video with controls', () => {
    expect(render(video({ src: 'https://cdn.test/v.mp4' }))).toBe(
      '<video src="https://cdn.test/v.mp4" controls></video>'
    );
  });

  it('renders every attribute', () => {
    expect(
      render(
        video({
          src: 'https://cdn.test/v.mp4',
          poster: 'https://cdn.test/p.jpg',
          width: 1280,
          height: 720,
          muted: true,
          loop: true,
          playsinline: true,
          autoplay: true,
        })
      )
    ).toBe(
      '<video src="https://cdn.test/v.mp4" poster="https://cdn.test/p.jpg" width="1280" height="720"' +
        ' controls muted loop playsinline autoplay></video>'
    );
  });

  it('never autoplays with sound', () => {
    expect(render(video({ src: 'https://cdn.test/v.mp4', autoplay: true }))).toBe(
      '<video src="https://cdn.test/v.mp4" controls></video>'
    );
  });

  it('takes only true as on', () => {
    expect(
      render(video({ src: 'https://cdn.test/v.mp4', muted: 'true', loop: 1, autoplay: true }))
    ).toBe('<video src="https://cdn.test/v.mp4" controls></video>');
  });

  it.each([
    'http://cdn.test/v.mp4',
    '/v.mp4',
    'https:///v.mp4',
    'https://\\evil.test/v.mp4',
    'data:video/mp4;base64,AA',
    'javascript:x',
    null,
  ])('drops a video whose src is %j', (src) => {
    expect(render(video({ src }))).toBe('');
  });

  it('drops an http poster and keeps the video', () => {
    expect(render(video({ src: 'https://cdn.test/v.mp4', poster: 'http://cdn.test/p.jpg' }))).toBe(
      '<video src="https://cdn.test/v.mp4" controls></video>'
    );
  });

  it('escapes the src', () => {
    expect(render(video({ src: 'https://cdn.test/v.mp4?a=1&b="2"' }))).toBe(
      '<video src="https://cdn.test/v.mp4?a=1&amp;b=&quot;2&quot;" controls></video>'
    );
  });
});

describe('embed', () => {
  it('renders YouTube from youtube-nocookie.com', () => {
    expect(render(embed({ provider: 'youtube', id: 'dQw4w9WgXcQ' }))).toBe(
      '<iframe src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" title="YouTube video"' +
        IFRAME_TAIL
    );
  });

  it('renders Vimeo from player.vimeo.com, with a title and size', () => {
    expect(
      render(
        embed({ provider: 'vimeo', id: '76979871', title: 'A "talk"', width: 640, height: 360 })
      )
    ).toBe(
      '<iframe src="https://player.vimeo.com/video/76979871" title="A &quot;talk&quot;"' +
        ' width="640" height="360"' +
        IFRAME_TAIL
    );
  });

  it.each([
    ['an unknown provider', { provider: 'evil', id: 'dQw4w9WgXcQ' }],
    ['no provider', { id: 'dQw4w9WgXcQ' }],
    ['a provider from Object.prototype', { provider: 'constructor', id: 'x' }],
    ['an id with a slash', { provider: 'youtube', id: '../../evil' }],
    ['an id with a quote', { provider: 'youtube', id: 'dQw4w9WgX"Q' }],
    ['a YouTube id of the wrong length', { provider: 'youtube', id: 'abc' }],
    ['a Vimeo id that is not a number', { provider: 'vimeo', id: 'abc' }],
    ['a YouTube playlist path as the id', { provider: 'youtube', id: 'videoseries' }],
    ['a YouTube live-channel path as the id', { provider: 'youtube', id: 'live_stream' }],
    ['an id too long', { provider: 'youtube', id: 'a'.repeat(65) }],
    ['a stored URL instead of an id', { provider: 'youtube', src: 'https://evil.test' }],
  ])('drops an embed with %s', (_label, attrs) => {
    expect(render(embed(attrs))).toBe('');
  });

  it('never takes the iframe URL from the body', () => {
    const html = render(
      embed({ provider: 'youtube', id: 'dQw4w9WgXcQ', src: 'https://evil.test', url: 'x' })
    );
    expect(html).toContain('src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
    expect(html).not.toContain('evil');
  });

  const custom: EmbedProvider = {
    name: 'clips',
    title: 'Clip',
    match: (url) => /^https:\/\/clips\.test\/(\w+)$/.exec(url)?.[1],
    src: (id) => `https://clips.test/embed/${id}`,
  };

  it('renders a host provider', () => {
    expect(render(embed({ provider: 'clips', id: 'abc' }), { embeds: [custom] })).toBe(
      '<iframe src="https://clips.test/embed/abc" title="Clip"' + IFRAME_TAIL
    );
  });

  it('collapses whitespace in the title', () => {
    expect(
      render(embed({ provider: 'youtube', id: 'dQw4w9WgXcQ', title: ' A\n  talk ' }))
    ).toContain('title="A talk"');
  });

  it.each([42, '', '  ', '\u00a0', null])(
    'uses the provider title for a stored title of %j',
    (title) => {
      expect(render(embed({ provider: 'youtube', id: 'dQw4w9WgXcQ', title }))).toContain(
        'title="YouTube video"'
      );
    }
  );

  it('defaults the title to the provider name', () => {
    expect(
      render(embed({ provider: 'clips', id: 'abc' }), { embeds: [{ ...custom, title: undefined }] })
    ).toContain('title="clips"');
  });

  it('lets a host provider replace a built-in one', () => {
    const youtube: EmbedProvider = {
      ...YOUTUBE,
      src: (id) => `https://www.youtube.com/embed/${id}`,
    };
    expect(
      render(embed({ provider: 'youtube', id: 'dQw4w9WgXcQ' }), { embeds: [youtube] })
    ).toContain('src="https://www.youtube.com/embed/dQw4w9WgXcQ"');
  });

  it('drops an embed whose provider builds a URL that is not https', () => {
    for (const src of ['http://clips.test/x', 'javascript:alert(1)', '//clips.test/x', '']) {
      expect(
        render(embed({ provider: 'clips', id: 'abc' }), { embeds: [{ ...custom, src: () => src }] })
      ).toBe('');
    }
  });

  it('drops an embed whose provider refuses the id', () => {
    expect(
      render(embed({ provider: 'clips', id: 'abc' }), {
        embeds: [{ ...custom, src: () => undefined }],
      })
    ).toBe('');
  });

  it.each(['Clips', '1clips', 'clips video', '', 'a'.repeat(33)])(
    'refuses a provider named %j',
    (name) => {
      expect(() => render(p(), { embeds: [{ ...custom, name }] })).toThrow(RangeError);
    }
  );
});

describe('embedFromUrl', () => {
  const youtube = (id: string) => ({ provider: 'youtube', id });
  const vimeo = (id: string) => ({ provider: 'vimeo', id });

  it.each([
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s', youtube('dQw4w9WgXcQ')],
    ['https://www.youtube.com/watch?feature=share&v=dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://m.youtube.com/watch?v=dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://youtu.be/dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://youtu.be/dQw4w9WgXcQ?si=abc', youtube('dQw4w9WgXcQ')],
    ['https://www.youtube.com/shorts/dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://www.youtube.com/embed/dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://www.youtube.com/live/dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['www.youtube.com/watch?v=dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['  https://youtu.be/dQw4w9WgXcQ  ', youtube('dQw4w9WgXcQ')],
    ['HTTPS://WWW.YOUTUBE.COM/watch?v=dQw4w9WgXcQ', youtube('dQw4w9WgXcQ')],
    ['https://vimeo.com/76979871', vimeo('76979871')],
    ['https://www.vimeo.com/76979871#t=10', vimeo('76979871')],
    ['https://vimeo.com/channels/staffpicks/76979871', vimeo('76979871')],
    ['https://vimeo.com/groups/shortfilms/videos/76979871', vimeo('76979871')],
    ['https://player.vimeo.com/video/76979871', vimeo('76979871')],
    ['https://vimeo.com/76979871/', vimeo('76979871')],
    ['https://vimeo.com/76979871?share=copy', vimeo('76979871')],
  ])('finds %s', (url, ref) => {
    expect(embedFromUrl(url)).toEqual(ref);
  });

  it.each([
    'https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ',
    'https://evil.test/youtube.com/watch?v=dQw4w9WgXcQ',
    'https://evilyoutube.com/watch?v=dQw4w9WgXcQ',
    'https://youtube.com@evil.test/watch?v=dQw4w9WgXcQ',
    'https://evil.test/?u=https://youtu.be/dQw4w9WgXcQ',
    'https://youtu.be.evil.test/dQw4w9WgXcQ',
    'https://vimeo.com.evil.test/76979871',
    'https://player.vimeo.com.evil.test/video/76979871',
    'https://evil.test/?u=https://player.vimeo.com/video/76979871',
    'https://vimeo.com/76979871abc',
    'https://www.youtube.com/embed/videoseries?si=abc&list=PL1234567890',
    'https://www.youtube.com/embed/live_stream?channel=UC1234567890',
    'https://vimeo.com/76979871/abcdef1234',
    'https://player.vimeo.com/video/76979871/abcdef1234',
    'https://player.vimeo.com/video/76979871?h=abcdef1234',
    'https://player.vimeo.com/video/76979871?autoplay=1&h=abcdef1234',
    'https://player.vimeo.com/video/76979871abc',
    'javascript:alert(1)//youtu.be/dQw4w9WgXcQ',
    'https://www.youtube.com/watch?v=short',
    'https://www.youtube.com/watch?v=dQw4w9WgXcQX',
    'https://www.youtube.com/watch?vv=dQw4w9WgXcQ',
    'https://www.youtube.com/channel/UC1234567890',
    'https://vimeo.com/about',
    'https://youtu.be/dQw4w9\nWgXcQ',
    '',
    42,
    undefined,
  ])('finds nothing in %j', (url) => {
    expect(embedFromUrl(url)).toBeUndefined();
  });

  it('tries host providers, and only accepts ids their src takes', () => {
    const clips: EmbedProvider = {
      name: 'clips',
      match: (url) => /^https:\/\/clips\.test\/([^/]+)$/.exec(url)?.[1],
      src: (id) => `https://clips.test/embed/${id}`,
    };
    expect(embedFromUrl('https://clips.test/abc', [clips])).toEqual({
      provider: 'clips',
      id: 'abc',
    });
    expect(embedFromUrl('https://clips.test/a.b', [clips])).toBeUndefined();
    expect(embedFromUrl('https://clips.test/abc')).toBeUndefined();
  });

  it('builds the URLs it reads back', () => {
    for (const provider of [YOUTUBE, VIMEO]) {
      const id = provider === YOUTUBE ? 'dQw4w9WgXcQ' : '76979871';
      expect(embedFromUrl(provider.src(id))).toEqual({ provider: provider.name, id });
    }
  });
});

describe('bodyText with media blocks', () => {
  it('adds nothing for them', () => {
    expect(
      bodyText(
        doc(
          p(text('a')),
          figure({ src: 'https://cdn.test/a.png', caption: 'c' }),
          video({ src: 'https://cdn.test/v.mp4' }),
          embed({ provider: 'youtube', id: 'dQw4w9WgXcQ' }),
          p(text('b'))
        )
      )
    ).toBe('a\n\nb');
  });
});
