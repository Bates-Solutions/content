import { describe, expect, it } from 'vitest';
import {
  canonicalUrl,
  isListed,
  isOwnCanonical,
  seoDescription,
  seoImage,
  seoTitle,
  siteUrl,
} from '../site.js';
import { article } from './fixtures.js';

const site = { origin: 'https://example.com' };

describe('siteUrl', () => {
  it('returns a URL on the origin unchanged', () => {
    expect(siteUrl(site, 'https://example.com/posts/a?x=1')).toBe(
      'https://example.com/posts/a?x=1'
    );
    expect(siteUrl(site, 'https://example.com/?b=2&a=1')).toBe('https://example.com/?b=2&a=1');
    expect(siteUrl({ origin: 'http://localhost:3000' }, 'http://localhost:3000/a')).toBe(
      'http://localhost:3000/a'
    );
  });

  it('checks only the path for dot and empty segments, not the query', () => {
    expect(siteUrl(site, 'https://example.com/search?u=https://x.org/a//b')).toBe(
      'https://example.com/search?u=https://x.org/a//b'
    );
    expect(siteUrl(site, 'https://example.com/go?to=/a/../b')).toBe(
      'https://example.com/go?to=/a/../b'
    );
  });

  it('keeps dots that are part of a segment', () => {
    for (const url of [
      'https://example.com/.well-known/x',
      'https://example.com/a.b',
      'https://example.com/...',
    ]) {
      expect(siteUrl(site, url)).toBe(url);
    }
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
    ['an encoded .. segment', 'https://example.com/a/.%2e/b'],
    ['an encoded . segment', 'https://example.com/a/%2E/b'],
    ['an encoded trailing .. segment', 'https://example.com/%2e%2e'],
    ['the bare origin, which is the home page without its /', 'https://example.com'],
    ['a query right after the origin', 'https://example.com?a=1'],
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

  it.each([
    ['with a path', 'https://example.com/blog', 'https://example.com/blog/a'],
    ['in upper case', 'https://Example.com', 'https://Example.com/a'],
    ['with an upper-case scheme', 'HTTPS://example.com', 'HTTPS://example.com/a'],
    ['with the https default port', 'https://example.com:443', 'https://example.com:443/a'],
    ['with the http default port', 'http://example.com:80', 'http://example.com:80/a'],
    ['with a zero-padded default port', 'https://example.com:0443', 'https://example.com:0443/a'],
    ['with a zero-padded port', 'https://example.com:08080', 'https://example.com:08080/a'],
  ])('throws for an origin %s, even with a URL spelled the same', (_, origin, url) => {
    expect(() => siteUrl({ origin }, url)).toThrow(RangeError);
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

  it('leaves out a link article, which has no page', () => {
    expect(isListed(article('a', { externalUrl: 'https://news.example.com/a' }))).toBe(false);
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

describe('canonicalUrl', () => {
  it('is the override when set, else the page URL', () => {
    const url = 'https://example.com/posts/a';
    expect(canonicalUrl(site, article('a'), url)).toBe(url);
    expect(
      canonicalUrl(
        site,
        article('a', { seo: { canonical: 'https://news.example.com/story' } }),
        url
      )
    ).toBe('https://news.example.com/story');
  });

  it('gives the page URL for an override naming it in another spelling', () => {
    const url = 'https://example.com/posts/a';
    const item = article('a', { seo: { canonical: 'HTTPS://Example.com:443/posts/a' } });
    expect(canonicalUrl(site, item, url)).toBe(url);
  });

  it('checks the page URL even with an override', () => {
    expect(() =>
      canonicalUrl(
        site,
        article('a', { seo: { canonical: 'https://news.example.com/story' } }),
        'https://other.example/a'
      )
    ).toThrow(RangeError);
  });
});

describe('isOwnCanonical on a home page', () => {
  it('treats an empty path as /', () => {
    const item = article('a', { seo: { canonical: 'https://Example.com' } });
    expect(isOwnCanonical(item, 'https://example.com/')).toBe(true);
    expect(
      isOwnCanonical(
        article('a', { seo: { canonical: 'https://example.com?x' } }),
        'https://example.com/?x'
      )
    ).toBe(true);
  });
});

describe('isOwnCanonical', () => {
  it('is false when neither URL is absolute', () => {
    expect(isOwnCanonical(article('a', { seo: { canonical: 'not a url' } }), 'not a url')).toBe(
      false
    );
  });

  const url = 'https://example.com/posts/a';
  it.each([
    [undefined, true],
    ['https://example.com/posts/a', true],
    ['HTTPS://EXAMPLE.com/posts/a', true],
    ['https://example.com:443/posts/a', true],
    ['https://example.com/Posts/a', false],
    ['https://example.com/posts/a?x=1', false],
    ['https://example.com/posts/b', false],
    ['https://example.com/posts/a/', false],
    ['https://news.example.com/story', false],
    ['not a url', false],
  ])('%s: %s', (canonical, own) => {
    const item = canonical === undefined ? article('a') : article('a', { seo: { canonical } });
    expect(isOwnCanonical(item, url)).toBe(own);
  });
});
