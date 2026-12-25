import { describe, expect, it } from 'vitest';
import {
  MAX_HEADLINE_LENGTH,
  MIN_BREADCRUMB_ITEMS,
  articleJsonLd,
  breadcrumbJsonLd,
  categoryCrumbs,
  headline,
  jsonLdScript,
  pageCrumbs,
  serializeJsonLd,
  webSiteJsonLd,
} from '../jsonld.js';
import { ORIGIN, article, author, category, page, site } from './fixtures.js';

const image = { url: `${ORIGIN}/img/hero.jpg`, alt: 'Hero', width: 1200, height: 630 };
const logo = { url: `${ORIGIN}/logo.png`, alt: 'Logo', width: 600, height: 60 };

describe('serializeJsonLd and jsonLdScript', () => {
  const tricky = {
    '@type': 'Thing',
    name: '</script><script>alert(1)</script> <!-- & -->',
    text: 'line\u2028separator\u2029paragraph',
  };

  it('escapes what could end the script element or open a comment', () => {
    const json = serializeJsonLd(tricky);
    expect(json).not.toMatch(/[<>&\u2028\u2029]/);
    expect(json).toContain('\\u003c/script\\u003e');
    expect(json).toContain('\\u003c!--');
    expect(json).toContain('\\u0026');
    expect(json).toContain('\\u2028');
    expect(json).toContain('\\u2029');
  });

  it('parses back to the same value', () => {
    expect(JSON.parse(serializeJsonLd(tricky))).toEqual(tricky);
    const list = [tricky, { '@type': 'Other', n: 1 }];
    expect(JSON.parse(serializeJsonLd(list))).toEqual(list);
  });

  it('wraps the JSON in one script element', () => {
    const script = jsonLdScript(tricky);
    expect(script.startsWith('<script type="application/ld+json">')).toBe(true);
    expect(script.endsWith('</script>')).toBe(true);
    expect(script.match(/<\/script>/g)).toHaveLength(1);
    const inner = script.slice('<script type="application/ld+json">'.length, -'</script>'.length);
    expect(JSON.parse(inner)).toEqual(tricky);
  });
});

describe('headline', () => {
  it('keeps a short title', () => {
    expect(headline('Short')).toBe('Short');
    const exact = 'x'.repeat(MAX_HEADLINE_LENGTH);
    expect(headline(exact)).toBe(exact);
  });

  it(`cuts a long one to ${String(MAX_HEADLINE_LENGTH)} characters with an ellipsis`, () => {
    const cut = headline('word '.repeat(40));
    expect(Array.from(cut).length).toBeLessThanOrEqual(MAX_HEADLINE_LENGTH);
    // 109 characters of "word word ...", then the ellipsis.
    expect(cut).toBe(`${'word '.repeat(21)}word…`);
    expect(cut).not.toMatch(/\s…$/);
  });

  it('never splits a character outside the BMP', () => {
    const cut = headline('😀'.repeat(MAX_HEADLINE_LENGTH + 5));
    expect(Array.from(cut)).toHaveLength(MAX_HEADLINE_LENGTH);
    expect(cut).toBe(`${'😀'.repeat(MAX_HEADLINE_LENGTH - 1)}…`);
  });
});

describe('articleJsonLd', () => {
  it('builds a BlogPosting with the shared fallbacks, dates, authors and publisher', () => {
    const value = articleJsonLd({
      site: site({ language: 'en', logo, description: 'Site default' }),
      article: article('hello', {
        title: 'Hello',
        excerpt: 'An excerpt',
        featuredImage: image,
        authorIds: ['a1', 'gone', 'a2'],
        publishedAt: '2026-12-01T10:00:00+02:00',
        updatedAt: '2026-12-02T09:00:00.000Z',
      }),
      authors: [author('a1'), author('a2')],
    });
    expect(value).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BlogPosting',
      headline: 'Hello',
      description: 'An excerpt',
      image: [image.url],
      datePublished: '2026-12-01T08:00:00.000Z',
      dateModified: '2026-12-02T09:00:00.000Z',
      author: [
        { '@type': 'Person', name: 'Author a1', url: `${ORIGIN}/author/a1` },
        { '@type': 'Person', name: 'Author a2', url: `${ORIGIN}/author/a2` },
      ],
      publisher: {
        '@type': 'Organization',
        name: 'Example',
        url: `${ORIGIN}/`,
        logo: { '@type': 'ImageObject', url: logo.url, width: 600, height: 60 },
      },
      mainEntityOfPage: { '@type': 'WebPage', '@id': `${ORIGIN}/posts/hello` },
      url: `${ORIGIN}/posts/hello`,
      inLanguage: 'en',
    });
  });

  it.each(['Article', 'NewsArticle'] as const)('takes @type %s', (type) => {
    expect(articleJsonLd({ site: site(), article: article('x'), type })['@type']).toBe(type);
  });

  it('prefers SEO overrides, then item fields, then site defaults', () => {
    const seoImage = { url: `${ORIGIN}/img/seo.jpg`, alt: '' };
    const siteImage = { url: `${ORIGIN}/img/site.jpg`, alt: '' };
    const s = site({ description: 'Site', image: siteImage });
    const override = articleJsonLd({
      site: s,
      article: article('x', {
        excerpt: 'Excerpt',
        featuredImage: image,
        seo: { title: 'SEO title', description: 'SEO description', image: seoImage },
      }),
    });
    expect(override).toMatchObject({
      headline: 'SEO title',
      description: 'SEO description',
      image: [seoImage.url],
    });
    const fallback = articleJsonLd({ site: s, article: article('x') });
    expect(fallback).toMatchObject({
      headline: 'Article x',
      description: 'Site',
      image: [siteImage.url],
    });
  });

  it('leaves out what it has no value for', () => {
    const noAuthorPages = site();
    delete noAuthorPages.urls.author;
    const value = articleJsonLd({
      site: noAuthorPages,
      article: article('x', { publishedAt: undefined }),
      authors: [author('a1')],
    });
    for (const key of ['description', 'image', 'datePublished', 'inLanguage']) {
      expect(value).not.toHaveProperty(key);
    }
    expect(value.author).toEqual([{ '@type': 'Person', name: 'Author a1' }]);
    expect(value.publisher).toEqual({
      '@type': 'Organization',
      name: 'Example',
      url: `${ORIGIN}/`,
    });
    expect(articleJsonLd({ site: site(), article: article('x') })).not.toHaveProperty('author');
  });

  it('cuts a long headline', () => {
    const value = articleJsonLd({
      site: site(),
      article: article('x', { title: 'y'.repeat(300) }),
    });
    expect(Array.from(value.headline as string)).toHaveLength(MAX_HEADLINE_LENGTH);
  });

  it('takes an explicit url, checked against the origin', () => {
    const noArticles = site();
    delete noArticles.urls.article;
    const value = articleJsonLd({
      site: noArticles,
      article: article('x'),
      url: `${ORIGIN}/2026/x`,
    });
    expect(value.url).toBe(`${ORIGIN}/2026/x`);
    expect(() => articleJsonLd({ site: noArticles, article: article('x') })).toThrow(TypeError);
    expect(() =>
      articleJsonLd({ site: site(), article: article('x'), url: 'https://other.example/x' })
    ).toThrow(RangeError);
  });

  it('refuses a date without an offset', () => {
    expect(() =>
      articleJsonLd({ site: site(), article: article('x', { publishedAt: '2026-12-01T10:00:00' }) })
    ).toThrow(RangeError);
    expect(() =>
      articleJsonLd({ site: site(), article: article('x', { updatedAt: '2026-12-01T10:00:00' }) })
    ).toThrow(RangeError);
  });
});

describe('webSiteJsonLd', () => {
  it('describes the site', () => {
    expect(webSiteJsonLd(site({ description: 'All the news', language: 'en-CA', logo }))).toEqual({
      '@context': 'https://schema.org',
      '@type': 'WebSite',
      name: 'Example',
      url: `${ORIGIN}/`,
      description: 'All the news',
      inLanguage: 'en-CA',
      publisher: {
        '@type': 'Organization',
        name: 'Example',
        url: `${ORIGIN}/`,
        logo: { '@type': 'ImageObject', url: logo.url, width: 600, height: 60 },
      },
    });
  });

  it('handles an origin written with a trailing slash', () => {
    expect(webSiteJsonLd(site({ origin: `${ORIGIN}/` })).url).toBe(`${ORIGIN}/`);
  });
});

describe('breadcrumbs', () => {
  const root = category('news');
  const mid = category('local', 'news');
  const leaf = category('city', 'local');

  it('follows a nested category chain in order, root first', () => {
    const crumbs = categoryCrumbs(site(), leaf, [leaf, root, mid]);
    expect(crumbs).toEqual([
      { name: 'Category news', url: `${ORIGIN}/category/news` },
      { name: 'Category local', url: `${ORIGIN}/category/news/local` },
      { name: 'Category city', url: `${ORIGIN}/category/news/local/city` },
    ]);
    expect(breadcrumbJsonLd(site(), crumbs ?? [])).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        {
          '@type': 'ListItem',
          position: 1,
          name: 'Category news',
          item: `${ORIGIN}/category/news`,
        },
        {
          '@type': 'ListItem',
          position: 2,
          name: 'Category local',
          item: `${ORIGIN}/category/news/local`,
        },
        {
          '@type': 'ListItem',
          position: 3,
          name: 'Category city',
          item: `${ORIGIN}/category/news/local/city`,
        },
      ],
    });
  });

  it('gives a root category a trail of one, even when it is not in the list', () => {
    expect(categoryCrumbs(site(), root, [])).toEqual([
      { name: 'Category news', url: `${ORIGIN}/category/news` },
    ]);
  });

  it('gives no trail for a broken or looping category chain', () => {
    expect(categoryCrumbs(site(), leaf, [leaf, mid])).toBeUndefined();
    const a = category('a', 'b');
    const b = category('b', 'a');
    expect(categoryCrumbs(site(), a, [a, b])).toBeUndefined();
  });

  it('follows page ancestors, with SEO titles', () => {
    const about = page('about', { seo: { title: 'About us' } });
    const team = page('team', { parentId: 'about' });
    expect(pageCrumbs(site(), team, [team, about])).toEqual([
      { name: 'About us', url: `${ORIGIN}/about` },
      { name: 'Page team', url: `${ORIGIN}/about/team` },
    ]);
    expect(pageCrumbs(site(), team, [team])).toBeUndefined();
    const loop = page('loop', { parentId: 'loop2' });
    const loop2 = page('loop2', { parentId: 'loop' });
    expect(pageCrumbs(site(), loop, [loop, loop2])).toBeUndefined();
  });

  it('gives no trail when the site has no such pages', () => {
    const bare = site();
    delete bare.urls.category;
    delete bare.urls.page;
    expect(categoryCrumbs(bare, root, [root])).toBeUndefined();
    expect(pageCrumbs(bare, page('p'), [])).toBeUndefined();
  });

  it('checks every crumb url', () => {
    expect(() =>
      breadcrumbJsonLd(site(), [
        { name: 'Home', url: `${ORIGIN}/` },
        { name: 'x', url: '/relative' },
      ])
    ).toThrow(RangeError);
  });

  it(`gives no list for a trail shorter than ${String(MIN_BREADCRUMB_ITEMS)}`, () => {
    expect(breadcrumbJsonLd(site(), [])).toBeUndefined();
    const top = categoryCrumbs(site(), root, [root]) ?? [];
    expect(top).toHaveLength(1);
    expect(breadcrumbJsonLd(site(), top)).toBeUndefined();
    expect(breadcrumbJsonLd(site(), pageCrumbs(site(), page('about'), []) ?? [])).toBeUndefined();
  });

  it('builds an article trail from its category trail without repeating the category', () => {
    const trail = categoryCrumbs(site(), mid, [root, mid]) ?? [];
    const list = breadcrumbJsonLd(site(), [...trail, { name: 'Post', url: `${ORIGIN}/posts/x` }]);
    const names = (list?.itemListElement as { name: string }[]).map((item) => item.name);
    expect(names).toEqual(['Category news', 'Category local', 'Post']);
  });
});

describe('articleJsonLd with seo.canonical', () => {
  it('uses the override as url and mainEntityOfPage', () => {
    const value = articleJsonLd({
      site: site(),
      article: article('syn', { seo: { canonical: 'https://news.example.com/story' } }),
    });
    expect(value['url']).toBe('https://news.example.com/story');
    expect(value['mainEntityOfPage']).toStrictEqual({
      '@type': 'WebPage',
      '@id': 'https://news.example.com/story',
    });
  });

  it('still checks the page URL when an override is set', () => {
    expect(() =>
      articleJsonLd({
        site: site(),
        article: article('syn', { seo: { canonical: 'https://news.example.com/story' } }),
        url: 'https://elsewhere.example.com/posts/syn',
      })
    ).toThrow(RangeError);
  });
});
