import { parseSitemap } from '@bates-solutions/content-indexnow';
import { describe, expect, it } from 'vitest';
import {
  MAX_SITEMAP_URLS,
  type SitemapEntry,
  chunkSitemap,
  renderSitemap,
  renderSitemapIndex,
  sitemapEntries,
} from '../sitemap.js';
import { ORIGIN, article, author, category, page, site, tag } from './fixtures.js';

const locs = (entries: SitemapEntry[]): string[] => entries.map((e) => e.loc);

describe('sitemapEntries', () => {
  it('lists published articles and pages with their lastmod', () => {
    const entries = sitemapEntries(site(), {
      articles: [article('one', { updatedAt: '2026-12-02T08:00:00.000Z' })],
      pages: [page('about')],
    });
    expect(entries).toStrictEqual([
      { loc: `${ORIGIN}/posts/one`, lastmod: '2026-12-02T08:00:00.000Z' },
      { loc: `${ORIGIN}/about`, lastmod: '2026-11-02T09:00:00.000Z' },
    ]);
  });

  it('leaves out unpublished and noindex items', () => {
    const entries = sitemapEntries(site(), {
      articles: [
        article('draft', { status: 'draft' }),
        article('scheduled', { status: 'scheduled' }),
        article('hidden', { seo: { noindex: true } }),
        article('shown'),
      ],
      pages: [page('gone', { status: 'archived' }), page('private', { seo: { noindex: true } })],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/posts/shown`]);
  });

  it('builds nested page URLs from every passed page, published or not', () => {
    const entries = sitemapEntries(site(), {
      pages: [
        page('team', { parentId: 'about' }),
        page('about', { status: 'draft' }),
        page('lead', { parentId: 'team' }),
      ],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/about/team`, `${ORIGIN}/about/team/lead`]);
  });

  it('leaves out pages whose parent chain is broken', () => {
    const entries = sitemapEntries(site(), {
      pages: [
        page('orphan', { parentId: 'missing' }),
        page('a', { parentId: 'b' }),
        page('b', { parentId: 'a' }),
        page('fine'),
      ],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/fine`]);
  });

  it('lists the archives of terms published articles reference, dated by the newest', () => {
    // Newest first, so taking the last article seen would give the wrong date.
    const entries = sitemapEntries(site(), {
      articles: [
        article('new', {
          categoryIds: ['news'],
          authorIds: ['a2'],
          updatedAt: '2026-12-05T00:00:00.000Z',
          seo: { noindex: true },
        }),
        article('old', {
          categoryIds: ['news'],
          tagIds: ['t1'],
          updatedAt: '2026-12-01T00:00:00.000Z',
        }),
        article('draft', {
          status: 'draft',
          categoryIds: ['local'],
          tagIds: ['t2'],
          updatedAt: '2026-12-09T00:00:00.000Z',
        }),
      ],
      categories: [category('news'), category('local', 'news')],
      tags: [tag('t1'), tag('t2')],
      authors: [author('a1'), author('a2'), author('a3')],
    });
    expect(entries).toStrictEqual([
      { loc: `${ORIGIN}/posts/old`, lastmod: '2026-12-01T00:00:00.000Z' },
      { loc: `${ORIGIN}/category/news`, lastmod: '2026-12-05T00:00:00.000Z' },
      { loc: `${ORIGIN}/tag/t1`, lastmod: '2026-12-01T00:00:00.000Z' },
      { loc: `${ORIGIN}/author/a1`, lastmod: '2026-12-01T00:00:00.000Z' },
      { loc: `${ORIGIN}/author/a2`, lastmod: '2026-12-05T00:00:00.000Z' },
    ]);
  });

  it('leaves out a link article, but counts it toward its archives', () => {
    const entries = sitemapEntries(site(), {
      articles: [
        article('page', { categoryIds: ['news'], updatedAt: '2026-12-01T00:00:00.000Z' }),
        article('link', {
          externalUrl: 'https://news.example.com/story',
          categoryIds: ['news'],
          updatedAt: '2026-12-05T00:00:00.000Z',
        }),
      ],
      categories: [category('news')],
    });
    expect(entries).toStrictEqual([
      { loc: `${ORIGIN}/posts/page`, lastmod: '2026-12-01T00:00:00.000Z' },
      { loc: `${ORIGIN}/category/news`, lastmod: '2026-12-05T00:00:00.000Z' },
    ]);
  });

  it('compares lastmod as instants, not strings', () => {
    const entries = sitemapEntries(site(), {
      // b is the later instant but the smaller string, and comes first: taking
      // the last seen or the larger string would both pick a.
      articles: [
        article('b', { tagIds: ['t'], updatedAt: '2026-12-01T08:00:00Z' }),
        article('a', { tagIds: ['t'], updatedAt: '2026-12-01T12:00:00+05:00' }),
      ],
      tags: [tag('t')],
    });
    expect(entries.at(-1)).toStrictEqual({
      loc: `${ORIGIN}/tag/t`,
      lastmod: '2026-12-01T08:00:00Z',
    });
  });

  it('lists empty terms on request, without a lastmod', () => {
    const entries = sitemapEntries(site(), {
      categories: [category('news'), category('local', 'news')],
      includeEmptyTerms: true,
    });
    expect(entries).toStrictEqual([
      { loc: `${ORIGIN}/category/news` },
      { loc: `${ORIGIN}/category/news/local` },
    ]);
  });

  it('leaves out categories whose parent chain is broken', () => {
    const entries = sitemapEntries(site(), {
      categories: [category('x', 'missing'), category('p', 'q'), category('q', 'p')],
      includeEmptyTerms: true,
    });
    expect(entries).toStrictEqual([]);
  });

  it('lists only the kinds the site has URL builders for', () => {
    const entries = sitemapEntries(site({ urls: { tag: (t) => `${ORIGIN}/t/${t.slug}` } }), {
      articles: [article('a', { tagIds: ['t1'], categoryIds: ['c'] })],
      pages: [page('about')],
      categories: [category('c')],
      tags: [tag('t1')],
      authors: [author('a1')],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/t/t1`]);
  });

  it('lists a URL once, with the newest lastmod', () => {
    const entries = sitemapEntries(site({ urls: { article: () => `${ORIGIN}/same` } }), {
      articles: [
        article('a', { updatedAt: '2026-12-01T00:00:00.000Z' }),
        article('b', { updatedAt: '2026-12-03T00:00:00.000Z' }),
        article('c', { updatedAt: '2026-12-02T00:00:00.000Z' }),
      ],
    });
    expect(entries).toStrictEqual([{ loc: `${ORIGIN}/same`, lastmod: '2026-12-03T00:00:00.000Z' }]);
  });

  it('throws when a builder returns a URL off the site', () => {
    expect(() =>
      sitemapEntries(site({ urls: { article: (a) => `/posts/${a.slug}` } }), {
        articles: [article('a')],
      })
    ).toThrow(RangeError);
  });
});

describe('renderSitemap', () => {
  it('renders a urlset with escaped locations', () => {
    expect(
      renderSitemap([
        { loc: `${ORIGIN}/a?x=1&y=2`, lastmod: '2026-12-01T00:00:00.000Z' },
        { loc: `${ORIGIN}/b` },
      ])
    ).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        `  <url><loc>${ORIGIN}/a?x=1&amp;y=2</loc><lastmod>2026-12-01T00:00:00.000Z</lastmod></url>\n` +
        `  <url><loc>${ORIGIN}/b</loc></url>\n` +
        '</urlset>\n'
    );
  });

  it('reads back with the IndexNow sitemap parser', () => {
    const entries = sitemapEntries(site(), {
      articles: [
        article('fish-and-chips', { tagIds: ['t'], updatedAt: '2026-12-04T00:00:00.000Z' }),
      ],
      pages: [page('about')],
      tags: [tag('t')],
    });
    entries.push({ loc: `${ORIGIN}/search?q=a&page=2` });
    const parsed = parseSitemap(renderSitemap(entries));
    expect(parsed.urls).toStrictEqual(entries.map((e) => ({ loc: e.loc, lastmod: e.lastmod })));
    expect(parsed.sitemaps).toStrictEqual([]);
  });

  it('renders an empty urlset', () => {
    expect(parseSitemap(renderSitemap([])).urls).toStrictEqual([]);
  });

  it('refuses more URLs than one sitemap may hold', () => {
    const entries = Array.from({ length: MAX_SITEMAP_URLS + 1 }, (_, i) => ({
      loc: `${ORIGIN}/${String(i)}`,
    }));
    expect(() => renderSitemap(entries)).toThrow(RangeError);
    expect(() => renderSitemap(entries.slice(1))).not.toThrow();
  });

  // Builds two 26 MiB URLs and renders them three times: about 4 s on a CI
  // runner, so the default 5 s timeout fails it on a slow run.
  it('refuses a sitemap over 50 MiB, which chunkSitemap splits', { timeout: 30_000 }, () => {
    const big = [0, 1].map((i) => ({
      loc: `${ORIGIN}/${String(i)}${'a'.repeat(26 * 1024 * 1024)}`,
    }));
    expect(() => renderSitemap(big)).toThrow(RangeError);
    expect(() => renderSitemap(big.slice(1))).not.toThrow();
    expect(chunkSitemap(big)).toHaveLength(2);
  });
});

describe('chunkSitemap', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    loc: `${ORIGIN}/${String(i)}`,
    lastmod: '2026-12-01T00:00:00.000Z',
  }));
  const back = (files: string[]): SitemapEntry[] => files.flatMap((f) => parseSitemap(f).urls);

  it('fits a small site in one file, the same as renderSitemap', () => {
    expect(chunkSitemap(entries)).toStrictEqual([renderSitemap(entries)]);
  });

  it('always returns at least one file', () => {
    expect(chunkSitemap([])).toStrictEqual([renderSitemap([])]);
  });

  it('splits at the URL limit, in order', () => {
    const files = chunkSitemap(entries, { maxUrls: 2 });
    expect(files.map((f) => parseSitemap(f).urls.length)).toStrictEqual([2, 2, 1]);
    expect(back(files)).toStrictEqual(entries);
  });

  it('splits at the byte limit, every file within it', () => {
    const one = renderSitemap(entries.slice(0, 1));
    const two = renderSitemap(entries.slice(0, 2));
    const maxBytes = two.length; // all ASCII, so characters are bytes
    const files = chunkSitemap(entries, { maxBytes });
    expect(files.map((f) => parseSitemap(f).urls.length)).toStrictEqual([2, 2, 1]);
    for (const file of files) expect(file.length).toBeLessThanOrEqual(maxBytes);
    expect(back(files)).toStrictEqual(entries);
    expect(chunkSitemap(entries, { maxBytes: two.length - 1 })).toHaveLength(5);
    expect(() => chunkSitemap(entries, { maxBytes: one.length - 1 })).toThrow(RangeError);
  });

  it('counts multi-byte characters as bytes', () => {
    const wide = [{ loc: `${ORIGIN}/é` }, { loc: `${ORIGIN}/é` }];
    const two = renderSitemap(wide);
    expect(chunkSitemap(wide, { maxBytes: two.length })).toHaveLength(2);
    expect(chunkSitemap(wide, { maxBytes: two.length + 2 })).toHaveLength(1);
  });

  it.each([
    [{ maxUrls: 0 }],
    [{ maxUrls: 1.5 }],
    [{ maxUrls: MAX_SITEMAP_URLS + 1 }],
    [{ maxBytes: 0 }],
    [{ maxBytes: 50 * 1024 * 1024 + 1 }],
  ])('refuses limits out of range: %o', (options) => {
    expect(() => chunkSitemap(entries, options)).toThrow(RangeError);
  });
});

describe('renderSitemapIndex', () => {
  it('lists sitemap files, with or without lastmod', () => {
    const xml = renderSitemapIndex([
      `${ORIGIN}/sitemap-1.xml`,
      { loc: `${ORIGIN}/sitemap-2.xml`, lastmod: '2026-12-01T00:00:00.000Z' },
    ]);
    expect(xml).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        `  <sitemap><loc>${ORIGIN}/sitemap-1.xml</loc></sitemap>\n` +
        `  <sitemap><loc>${ORIGIN}/sitemap-2.xml</loc><lastmod>2026-12-01T00:00:00.000Z</lastmod></sitemap>\n` +
        '</sitemapindex>\n'
    );
    expect(parseSitemap(xml).sitemaps).toStrictEqual([
      `${ORIGIN}/sitemap-1.xml`,
      `${ORIGIN}/sitemap-2.xml`,
    ]);
  });

  it('refuses more files than an index may list', () => {
    const files = Array.from({ length: MAX_SITEMAP_URLS + 1 }, (_, i) => `${ORIGIN}/${String(i)}`);
    expect(() => renderSitemapIndex(files)).toThrow(RangeError);
    expect(() => renderSitemapIndex(files.slice(1))).not.toThrow();
  });
});

describe('sitemapEntries with seo.canonical', () => {
  it('leaves out an article whose canonical is on another site', () => {
    const entries = sitemapEntries(site(), {
      articles: [
        article('syn', { seo: { canonical: 'https://news.example.com/story' } }),
        article('own'),
      ],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/posts/own`]);
  });

  it('leaves out an item whose canonical is another page on this site', () => {
    const entries = sitemapEntries(site(), {
      articles: [article('copy', { seo: { canonical: `${ORIGIN}/posts/original` } })],
      pages: [page('about', { seo: { canonical: `${ORIGIN}/company` } })],
    });
    expect(locs(entries)).toStrictEqual([]);
  });

  it('keeps an item whose canonical is its own URL, however it is spelled', () => {
    const entries = sitemapEntries(site(), {
      articles: [article('self', { seo: { canonical: 'HTTPS://Example.com/posts/self' } })],
      pages: [page('about', { seo: { canonical: `${ORIGIN}/about` } })],
    });
    expect(locs(entries)).toStrictEqual([`${ORIGIN}/posts/self`, `${ORIGIN}/about`]);
  });

  it('still counts a syndicated article toward its term archives', () => {
    const entries = sitemapEntries(site(), {
      articles: [
        article('syn', {
          tagIds: ['t1'],
          updatedAt: '2026-12-05T00:00:00.000Z',
          seo: { canonical: 'https://news.example.com/story' },
        }),
      ],
      tags: [tag('t1')],
    });
    expect(entries).toStrictEqual([
      { loc: `${ORIGIN}/tag/t1`, lastmod: '2026-12-05T00:00:00.000Z' },
    ]);
  });
});
