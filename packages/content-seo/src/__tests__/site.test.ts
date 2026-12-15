import { describe, expect, it } from 'vitest';
import { isListed, seoDescription, seoImage, seoTitle, siteUrl } from '../site.js';
import { article } from './fixtures.js';

const site = { origin: 'https://example.com' };

describe('siteUrl', () => {
  it('returns a URL on the origin unchanged', () => {
    expect(siteUrl(site, 'https://example.com/posts/a?x=1')).toBe(
      'https://example.com/posts/a?x=1'
    );
    expect(siteUrl(site, 'https://example.com')).toBe('https://example.com');
    expect(siteUrl(site, 'https://example.com?b=2&a=1')).toBe('https://example.com?b=2&a=1');
  });

  it('keeps trailing slashes, which are the site’s own choice', () => {
    expect(siteUrl(site, 'https://example.com/')).toBe('https://example.com/');
    expect(siteUrl(site, 'https://example.com/posts/a/')).toBe('https://example.com/posts/a/');
    expect(siteUrl({ origin: 'https://example.com/' }, 'https://example.com/a')).toBe(
      'https://example.com/a'
    );
  });

  it.each([
    ['another host case', 'https://EXAMPLE.com/posts/a'],
    ['an explicit default port', 'https://example.com:443/posts/a'],
    ['a host that extends the origin', 'https://example.com.evil.example/a'],
    ['a . segment', 'https://example.com/about/./team'],
    ['a trailing . segment', 'https://example.com/about/.'],
    ['a .. segment', 'https://example.com/a/../b'],
    ['an empty segment', 'https://example.com/about//team'],
    ['a relative path', '/posts/a'],
    ['another host', 'https://evil.example/posts/a'],
    ['a subdomain', 'https://www.example.com/posts/a'],
    ['another scheme', 'http://example.com/posts/a'],
    ['a fragment', 'https://example.com/posts/a#top'],
    ['a space', 'https://example.com/posts/a b'],
    ['a protocol-relative URL', '//example.com/posts/a'],
    ['a javascript: URL', 'javascript:alert(1)'],
  ])('throws for %s', (_, url) => {
    expect(() => siteUrl(site, url)).toThrow(RangeError);
  });

  it('throws for an origin with a path', () => {
    expect(() => siteUrl({ origin: 'https://example.com/blog' }, 'https://example.com/a')).toThrow(
      RangeError
    );
  });
});

describe('isListed', () => {
  it('lists published items that are not noindex', () => {
    expect(isListed(article('a'))).toBe(true);
    expect(isListed(article('a', { seo: { noindex: false } }))).toBe(true);
  });

  it.each(['draft', 'in_review', 'scheduled', 'archived'] as const)('leaves out %s', (status) => {
    expect(isListed(article('a', { status }))).toBe(false);
  });

  it('leaves out noindex items', () => {
    expect(isListed(article('a', { seo: { noindex: true } }))).toBe(false);
  });
});

describe('fallbacks', () => {
  const image = { url: 'https://example.com/a.jpg', alt: 'A' };
  const override = { url: 'https://example.com/b.jpg', alt: 'B' };
  const siteImage = { url: 'https://example.com/site.jpg', alt: 'Site' };

  it('prefers the SEO override, then the item, then the site', () => {
    const plain = article('a', { excerpt: 'Excerpt', featuredImage: image });
    const seo = article('a', {
      excerpt: 'Excerpt',
      featuredImage: image,
      seo: { title: 'SEO title', description: 'SEO description', image: override },
    });
    const bare = article('a');
    const defaults = { description: 'Site description', image: siteImage };

    expect(seoTitle(seo)).toBe('SEO title');
    expect(seoTitle(plain)).toBe('Article a');
    expect(seoDescription(seo, defaults)).toBe('SEO description');
    expect(seoDescription(plain, defaults)).toBe('Excerpt');
    expect(seoDescription(bare, defaults)).toBe('Site description');
    expect(seoDescription(bare, {})).toBeUndefined();
    expect(seoImage(seo, defaults)).toBe(override);
    expect(seoImage(plain, defaults)).toBe(image);
    expect(seoImage(bare, defaults)).toBe(siteImage);
    expect(seoImage(bare, {})).toBeUndefined();
  });
});
