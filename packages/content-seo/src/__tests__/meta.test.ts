import { describe, expect, it } from 'vitest';
import { type MetaTag, headMeta } from '../meta.js';
import { ORIGIN, article, author, page, site } from './fixtures.js';

const image = { url: `${ORIGIN}/img/hero.jpg`, alt: 'Hero', width: 1200, height: 630 };

/** The tags as `key=content` lines, for compact assertions. */
const lines = (meta: MetaTag[]): string[] =>
  meta.map((tag) => `${'property' in tag ? tag.property : tag.name}=${tag.content}`);

describe('headMeta', () => {
  it('gives an article its title, canonical, Open Graph article tags and a large Twitter card', () => {
    const head = headMeta({
      site: site({ description: 'Site default' }),
      kind: 'article',
      item: article('hello', {
        title: 'Hello',
        excerpt: 'An excerpt',
        featuredImage: image,
        authorIds: ['a1', 'gone'],
        publishedAt: '2026-12-01T10:00:00-05:00',
        updatedAt: '2026-12-02T09:00:00.000Z',
      }),
      authors: [author('a1')],
      url: `${ORIGIN}/posts/hello`,
    });
    expect(head.title).toBe('Hello');
    expect(head.canonical).toBe(`${ORIGIN}/posts/hello`);
    expect(head.description).toBe('An excerpt');
    expect(head).not.toHaveProperty('robots');
    expect(lines(head.meta)).toEqual([
      'og:type=article',
      'og:title=Hello',
      `og:url=${ORIGIN}/posts/hello`,
      'og:site_name=Example',
      'og:description=An excerpt',
      `og:image=${image.url}`,
      'og:image:width=1200',
      'og:image:height=630',
      'og:image:alt=Hero',
      'article:published_time=2026-12-01T15:00:00.000Z',
      'article:modified_time=2026-12-02T09:00:00.000Z',
      `article:author=${ORIGIN}/author/a1`,
      'twitter:card=summary_large_image',
      'twitter:title=Hello',
      'twitter:description=An excerpt',
      `twitter:image=${image.url}`,
      'twitter:image:alt=Hero',
    ]);
  });

  it('names authors when the site has no author pages', () => {
    const noAuthorPages = site();
    delete noAuthorPages.urls.author;
    const head = headMeta({
      site: noAuthorPages,
      kind: 'article',
      item: article('x'),
      authors: [author('a1')],
      url: `${ORIGIN}/posts/x`,
    });
    expect(lines(head.meta)).toContain('article:author=Author a1');
  });

  it('prefers SEO overrides, then item fields, then site defaults', () => {
    const seoImage = { url: `${ORIGIN}/img/seo.jpg`, alt: '' };
    const s = site({ description: 'Site', image: { url: `${ORIGIN}/img/site.jpg`, alt: 'Site' } });
    const override = headMeta({
      site: s,
      kind: 'article',
      item: article('x', {
        excerpt: 'Excerpt',
        featuredImage: image,
        seo: { title: 'SEO title', description: 'SEO description', image: seoImage },
      }),
      url: `${ORIGIN}/posts/x`,
    });
    expect(override.title).toBe('SEO title');
    expect(override.description).toBe('SEO description');
    expect(lines(override.meta)).toContain(`og:image=${seoImage.url}`);
    // An empty alt text writes no alt tags.
    expect(lines(override.meta).some((l) => l.includes('image:alt'))).toBe(false);

    const fallback = headMeta({
      site: s,
      kind: 'article',
      item: article('x'),
      url: `${ORIGIN}/posts/x`,
    });
    expect(fallback.title).toBe('Article x');
    expect(fallback.description).toBe('Site');
    expect(lines(fallback.meta)).toContain(`og:image=${ORIGIN}/img/site.jpg`);
  });

  it('gives noindex to a link article, which has no page to index', () => {
    const meta = headMeta({
      site: site(),
      kind: 'article',
      item: article('x', { externalUrl: 'https://news.example.com/x' }),
      url: `${ORIGIN}/posts/x`,
    });
    expect(meta.robots).toBe('noindex');
  });

  it('gives noindex to an article or page that is not listed', () => {
    const hidden = headMeta({
      site: site(),
      kind: 'article',
      item: article('x', { seo: { noindex: true } }),
      url: `${ORIGIN}/posts/x`,
    });
    expect(hidden.robots).toBe('noindex');
    const draft = headMeta({
      site: site(),
      kind: 'page',
      item: page('p', { status: 'draft' }),
      url: `${ORIGIN}/p`,
    });
    expect(draft.robots).toBe('noindex');
  });

  it('gives a page og:type website, without article tags, and a small card with no image', () => {
    const head = headMeta({
      site: site(),
      kind: 'page',
      item: page('about'),
      url: `${ORIGIN}/about`,
    });
    expect(head.title).toBe('Page about');
    expect(head).not.toHaveProperty('description');
    expect(lines(head.meta)).toEqual([
      'og:type=website',
      'og:title=Page about',
      `og:url=${ORIGIN}/about`,
      'og:site_name=Example',
      'twitter:card=summary',
      'twitter:title=Page about',
    ]);
  });

  it('gives other pages the site name and description, or the ones passed', () => {
    const s = site({ description: 'All the news', image });
    const home = headMeta({ site: s, kind: 'website', url: `${ORIGIN}/` });
    expect(home.title).toBe('Example');
    expect(home.description).toBe('All the news');
    expect(lines(home.meta)).toContain('og:type=website');
    expect(lines(home.meta)).toContain('twitter:card=summary_large_image');
    const archive = headMeta({
      site: s,
      kind: 'website',
      url: `${ORIGIN}/tag/rust`,
      title: 'Rust posts',
      description: 'Everything tagged Rust',
    });
    expect(archive.title).toBe('Rust posts');
    expect(archive.description).toBe('Everything tagged Rust');
    expect(archive).not.toHaveProperty('robots');
    const search = headMeta({
      site: s,
      kind: 'website',
      url: `${ORIGIN}/search?q=rust`,
      noindex: true,
    });
    expect(search.robots).toBe('noindex');
  });

  it('checks the canonical url and refuses dates without an offset', () => {
    expect(() =>
      headMeta({ site: site(), kind: 'website', url: 'https://other.example/' })
    ).toThrow(RangeError);
    expect(() =>
      headMeta({
        site: site(),
        kind: 'article',
        item: article('x', { publishedAt: '2026-12-01T10:00:00' }),
        url: `${ORIGIN}/posts/x`,
      })
    ).toThrow(RangeError);
  });
});

describe('headMeta with seo.canonical', () => {
  it('uses an article override for the canonical link and og:url, and stays indexable', () => {
    const head = headMeta({
      site: site(),
      kind: 'article',
      item: article('syn', { seo: { canonical: 'https://news.example.com/story' } }),
      url: `${ORIGIN}/posts/syn`,
    });
    expect(head.canonical).toBe('https://news.example.com/story');
    expect(lines(head.meta)).toContain('og:url=https://news.example.com/story');
    expect(lines(head.meta)).not.toContain(`og:url=${ORIGIN}/posts/syn`);
    expect(head).not.toHaveProperty('robots');
  });

  it('uses a page override too', () => {
    const head = headMeta({
      site: site(),
      kind: 'page',
      item: page('about', { seo: { canonical: `${ORIGIN}/company` } }),
      url: `${ORIGIN}/about`,
    });
    expect(head.canonical).toBe(`${ORIGIN}/company`);
    expect(lines(head.meta)).toContain(`og:url=${ORIGIN}/company`);
  });

  it('still checks the page URL when an override is set', () => {
    expect(() =>
      headMeta({
        site: site(),
        kind: 'article',
        item: article('syn', { seo: { canonical: 'https://news.example.com/story' } }),
        url: 'https://elsewhere.example.com/posts/syn',
      })
    ).toThrow(RangeError);
  });
});
