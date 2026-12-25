import { XMLParser } from 'fast-xml-parser';
import { SyntaxValidator } from 'fast-xml-validator';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FEED_LIMIT, renderRss, rfc822Date } from '../rss.js';
import { ORIGIN, article, author, category, site } from './fixtures.js';

const feed = { title: 'Example', link: `${ORIGIN}/`, selfUrl: `${ORIGIN}/feed.xml` };

interface Item {
  title: string;
  link: string;
  guid: { '#text': string; '@_isPermaLink': string };
  pubDate: string;
  description?: string;
  'dc:creator'?: string | string[];
  category?: string | string[];
  'content:encoded'?: string;
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** The five XML entities and numeric references, decoded once. */
function decodeReferences(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
    (ref, hex, dec, name) =>
      hex !== undefined
        ? String.fromCodePoint(parseInt(hex as string, 16))
        : dec !== undefined
          ? String.fromCodePoint(Number(dec))
          : (NAMED[name as string] ?? ref)
  );
}

/** Parses a feed, failing the test unless it is well-formed XML. */
function parse(xml: string): {
  rss: Record<string, string>;
  channel: Record<string, unknown>;
  items: Item[];
} {
  expect(SyntaxValidator.validate(xml)).toBe(true);
  const doc = new XMLParser({
    ignoreAttributes: false,
    isArray: (name) => name === 'item',
    parseTagValue: false,
    // Decode every reference in one pass, so text is never unescaped twice.
    processEntities: false,
    tagValueProcessor: (_name: string, value: string) => decodeReferences(value),
  }).parse(xml) as { rss: Record<string, string> & { channel: Record<string, unknown> } };
  const channel = doc.rss.channel;
  return { rss: doc.rss, channel, items: (channel.item as Item[] | undefined) ?? [] };
}

describe('rfc822Date', () => {
  it.each([
    ['2026-12-01T10:00:00.000Z', 'Tue, 01 Dec 2026 10:00:00 GMT'],
    ['1970-01-01T00:00:00.000Z', 'Thu, 01 Jan 1970 00:00:00 GMT'],
    ['2026-12-01T10:00:00+05:30', 'Tue, 01 Dec 2026 04:30:00 GMT'],
    ['2026-12-31T23:30:00-02:00', 'Fri, 01 Jan 2027 01:30:00 GMT'],
    ['2028-02-29T09:05:07.999Z', 'Tue, 29 Feb 2028 09:05:07 GMT'],
  ])('%s is %s', (input, expected) => {
    expect(rfc822Date(input)).toBe(expected);
  });

  it.each(['yesterday', 'Dec 1 2026', '2026-12-01T10:00:00', '2026-12-01'])(
    'throws on %s, which has no offset or is not ISO 8601',
    (value) => {
      expect(() => rfc822Date(value)).toThrow(RangeError);
    }
  );
});

describe('renderRss', () => {
  it('writes a well-formed RSS 2.0 channel with the three namespaces', () => {
    const { rss, channel } = parse(
      renderRss({ site: site({ language: 'en', description: 'All the news' }), feed, articles: [] })
    );
    expect(rss['@_version']).toBe('2.0');
    expect(rss['@_xmlns:atom']).toBe('http://www.w3.org/2005/Atom');
    expect(rss['@_xmlns:content']).toBe('http://purl.org/rss/1.0/modules/content/');
    expect(rss['@_xmlns:dc']).toBe('http://purl.org/dc/elements/1.1/');
    expect(channel.title).toBe('Example');
    expect(channel.link).toBe(`${ORIGIN}/`);
    expect(channel.description).toBe('All the news');
    expect(channel.language).toBe('en');
    expect(channel['atom:link']).toEqual({
      '@_href': `${ORIGIN}/feed.xml`,
      '@_rel': 'self',
      '@_type': 'application/rss+xml',
    });
    expect(channel).not.toHaveProperty('lastBuildDate');
    expect(channel).not.toHaveProperty('item');
  });

  it('describes the channel with the feed description, then the site, then the title', () => {
    const described = parse(
      renderRss({
        site: site({ description: 'Site' }),
        feed: { ...feed, description: 'Feed' },
        articles: [],
      })
    );
    expect(described.channel.description).toBe('Feed');
    const literal = parse(
      renderRss({ site: site(), feed: { ...feed, description: 'Use &#x3C; for <' }, articles: [] })
    );
    expect(literal.channel.description).toBe('Use &#x3C; for <');
    expect(parse(renderRss({ site: site(), feed, articles: [] })).channel.description).toBe(
      'Example'
    );
  });

  it('writes one item per listed article with link, permalink guid and date', () => {
    const { channel, items } = parse(
      renderRss({ site: site(), feed, articles: [article('hello', { title: 'Hello' })] })
    );
    expect(items).toEqual([
      {
        title: 'Hello',
        link: `${ORIGIN}/posts/hello`,
        guid: { '#text': `${ORIGIN}/posts/hello`, '@_isPermaLink': 'true' },
        pubDate: 'Tue, 01 Dec 2026 10:00:00 GMT',
      },
    ]);
    expect(channel.lastBuildDate).toBe('Tue, 01 Dec 2026 10:00:00 GMT');
  });

  it('leaves out articles that are not published, noindex ones and link articles', () => {
    const { items } = parse(
      renderRss({
        site: site(),
        feed,
        articles: [
          article('draft', { status: 'draft' }),
          article('review', { status: 'in_review' }),
          article('scheduled', { status: 'scheduled' }),
          article('archived', { status: 'archived' }),
          article('hidden', { seo: { noindex: true } }),
          article('link', { externalUrl: 'https://news.example.com/link' }),
          article('shown'),
        ],
      })
    );
    expect(items.map((i) => i.link)).toEqual([`${ORIGIN}/posts/shown`]);
  });

  it('orders newest first, cuts at the limit and dates the channel by the newest item', () => {
    const articles = [
      article('old', { publishedAt: '2026-01-01T00:00:00.000Z' }),
      article('new', { publishedAt: '2026-12-10T00:00:00.000Z' }),
      article('mid', { publishedAt: '2026-06-01T00:00:00.000Z' }),
    ];
    const { channel, items } = parse(renderRss({ site: site(), feed, articles, limit: 2 }));
    expect(items.map((i) => i.title)).toEqual(['Article new', 'Article mid']);
    expect(channel.lastBuildDate).toBe('Thu, 10 Dec 2026 00:00:00 GMT');
  });

  it('compares dates in time, not as text', () => {
    const articles = [
      article('utc', { publishedAt: '2026-12-01T10:00:00.000Z' }),
      // Later in time, though it sorts earlier as a string.
      article('ahead', { publishedAt: '2026-12-01T09:30:00-01:00' }),
    ];
    const { items } = parse(renderRss({ site: site(), feed, articles }));
    expect(items.map((i) => i.title)).toEqual(['Article ahead', 'Article utc']);
  });

  it('dates an article with no publishedAt by updatedAt', () => {
    const { items } = parse(
      renderRss({
        site: site(),
        feed,
        articles: [article('x', { publishedAt: undefined, updatedAt: '2026-12-05T08:00:00.000Z' })],
      })
    );
    expect(items[0]?.pubDate).toBe('Sat, 05 Dec 2026 08:00:00 GMT');
  });

  it(`keeps ${String(DEFAULT_FEED_LIMIT)} items by default, and none at limit 0`, () => {
    const articles = Array.from({ length: 25 }, (_, i) =>
      article(`a${String(i).padStart(2, '0')}`, {
        publishedAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
      })
    );
    expect(parse(renderRss({ site: site(), feed, articles })).items).toHaveLength(20);
    expect(parse(renderRss({ site: site(), feed, articles, limit: 0 })).items).toHaveLength(0);
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects limit %s', (limit) => {
    expect(() => renderRss({ site: site(), feed, articles: [], limit })).toThrow(RangeError);
  });

  it('names each author and category, skipping ids with no match', () => {
    const { items } = parse(
      renderRss({
        site: site(),
        feed,
        articles: [article('x', { authorIds: ['a1', 'gone', 'a2'], categoryIds: ['c1', 'gone'] })],
        authors: [author('a1'), author('a2')],
        categories: [category('c1'), category('c2')],
      })
    );
    expect(items[0]?.['dc:creator']).toEqual(['Author a1', 'Author a2']);
    expect(items[0]?.category).toBe('Category c1');
  });

  it('writes no creator or category when none are passed', () => {
    const xml = renderRss({
      site: site(),
      feed,
      articles: [article('x', { categoryIds: ['c1'] })],
    });
    expect(xml).not.toContain('<dc:creator>');
    expect(xml).not.toContain('<category>');
  });

  it('describes items with the SEO override, then the excerpt, then the site default', () => {
    const { items } = parse(
      renderRss({
        site: site({ description: 'Default' }),
        feed,
        articles: [
          article('seo', {
            excerpt: 'Excerpt',
            seo: { description: 'Override' },
            publishedAt: '2026-12-03T00:00:00.000Z',
          }),
          article('excerpt', { excerpt: 'Excerpt', publishedAt: '2026-12-02T00:00:00.000Z' }),
          article('none', { publishedAt: '2026-12-01T00:00:00.000Z' }),
        ],
      })
    );
    expect(items.map((i) => i.description)).toEqual(['Override', 'Excerpt', 'Default']);
  });

  it('leaves out the description when there is no fallback', () => {
    expect(
      parse(renderRss({ site: site(), feed, articles: [article('x')] })).items[0]
    ).not.toHaveProperty('description');
  });

  it('uses the SEO title for items', () => {
    const { items } = parse(
      renderRss({
        site: site(),
        feed,
        articles: [article('x', { seo: { title: 'Better title' } })],
      })
    );
    expect(items[0]?.title).toBe('Better title');
  });

  it('escapes markup and drops characters XML forbids in titles, names and descriptions', () => {
    const xml = renderRss({
      site: site(),
      feed: { ...feed, title: 'Tom & "Jerry" <news>' },
      articles: [
        article('x', {
          title: 'A < B & C\u0001',
          excerpt: "It's <b>bold</b>\u000b",
          authorIds: ['a1'],
          categoryIds: ['c1'],
        }),
      ],
      authors: [{ ...author('a1'), name: "O'Brien & <Co>" }],
      categories: [{ ...category('c1'), name: 'R&D <lab>' }],
    });
    const { channel, items } = parse(xml);
    expect(channel.title).toBe('Tom & "Jerry" <news>');
    expect(xml).toContain('<title>A &#x3C; B &#x26; C</title>');
    // Descriptions are HTML to readers, so the text is escaped as HTML, then as XML.
    expect(xml).toContain(
      '<description>It&apos;s &amp;lt;b&amp;gt;bold&amp;lt;/b&amp;gt;</description>'
    );
    expect(items[0]?.description).toBe("It's &lt;b&gt;bold&lt;/b&gt;");
    expect(xml).toContain('<dc:creator>O&apos;Brien &#x26; &#x3C;Co&gt;</dc:creator>');
    expect(xml).toContain('<category>R&#x26;D &#x3C;lab&gt;</category>');
    expect(items).toHaveLength(1);
  });

  it('writes content:encoded only when html is given, splitting ]]> across sections', () => {
    const articles = [article('x')];
    expect(renderRss({ site: site(), feed, articles })).not.toContain('content:encoded');

    const xml = renderRss({
      site: site(),
      feed,
      articles,
      html: () => '<p>a ]]> b & c</p>\u0000',
    });
    expect(xml).toContain(
      '<content:encoded><![CDATA[<p>a ]]]]><![CDATA[> b & c</p>]]></content:encoded>'
    );
    expect(parse(xml).items[0]?.['content:encoded']).toBe('<p>a ]]> b & c</p>');
  });

  it('skips content:encoded for an article the html hook returns nothing for', () => {
    const xml = renderRss({ site: site(), feed, articles: [article('x')], html: () => undefined });
    expect(xml).not.toContain('content:encoded');
  });

  it('checks every link against the site origin', () => {
    expect(() =>
      renderRss({ site: site(), feed: { ...feed, link: 'https://other.example/' }, articles: [] })
    ).toThrow(RangeError);
    expect(() =>
      renderRss({ site: site(), feed: { ...feed, selfUrl: '/feed.xml' }, articles: [] })
    ).toThrow(RangeError);
    const bad = site();
    bad.urls.article = (a) => `${ORIGIN}/posts/../${a.slug}`;
    expect(() => renderRss({ site: bad, feed, articles: [article('x')] })).toThrow(RangeError);
  });

  it('throws without an article URL builder', () => {
    const noArticles = site();
    delete noArticles.urls.article;
    expect(() => renderRss({ site: noArticles, feed, articles: [] })).toThrow(TypeError);
  });

  it('throws on an item date that does not parse', () => {
    expect(() =>
      renderRss({ site: site(), feed, articles: [article('x', { publishedAt: 'soon' })] })
    ).toThrow(RangeError);
    expect(() =>
      renderRss({
        site: site(),
        feed,
        articles: [article('x', { publishedAt: '2026-12-01T10:00:00' })],
      })
    ).toThrow(RangeError);
  });

  it('builds term feeds from the same function', () => {
    const articles = [article('x', { categoryIds: ['c1'] }), article('y')];
    const inCategory = articles.filter((a) => a.categoryIds.includes('c1'));
    const { channel, items } = parse(
      renderRss({
        site: site(),
        feed: {
          title: 'Example: Category c1',
          link: `${ORIGIN}/category/c1`,
          selfUrl: `${ORIGIN}/category/c1/feed.xml`,
        },
        articles: inCategory,
      })
    );
    expect(channel.link).toBe(`${ORIGIN}/category/c1`);
    expect(items.map((i) => i.link)).toEqual([`${ORIGIN}/posts/x`]);
  });

  it('renders the same bytes for the same input', () => {
    const options = { site: site(), feed, articles: [article('b'), article('a')] };
    const xml = renderRss(options);
    expect(renderRss(options)).toBe(xml);
    // Equal dates fall back to id order.
    expect(parse(xml).items.map((i) => i.title)).toEqual(['Article a', 'Article b']);
  });
});

describe('renderRss with seo.canonical', () => {
  it('keeps a syndicated article, linked to its page on this site', () => {
    const xml = renderRss({
      site: site(),
      feed,
      articles: [article('syn', { seo: { canonical: 'https://news.example.com/story' } })],
    });
    const { items } = parse(xml);
    expect(items.map((i) => i.link)).toEqual([`${ORIGIN}/posts/syn`]);
  });
});
