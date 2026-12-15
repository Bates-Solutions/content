import { describe, expect, it } from 'vitest';
import { renderRobots } from '../robots.js';

describe('renderRobots', () => {
  it('allows everything by default', () => {
    expect(renderRobots()).toBe('User-agent: *\nAllow: /\n');
  });

  it('lists rules and sitemaps', () => {
    expect(
      renderRobots({
        allow: ['/admin/help'],
        disallow: ['/admin', '/search'],
        sitemaps: ['https://example.com/sitemap.xml', 'https://example.com/news.xml'],
      })
    ).toBe(
      [
        'User-agent: *',
        'Allow: /admin/help',
        'Disallow: /admin',
        'Disallow: /search',
        '',
        'Sitemap: https://example.com/sitemap.xml',
        'Sitemap: https://example.com/news.xml',
        '',
      ].join('\n')
    );
  });

  it.each([
    ['a path without a leading slash', { disallow: ['admin'] }],
    ['a line break in a path', { disallow: ['/a\nUser-agent: evil'] }],
    ['a relative sitemap', { sitemaps: ['/sitemap.xml'] }],
    ['a line break in a sitemap', { sitemaps: ['https://example.com/s.xml\nDisallow: /'] }],
  ])('throws for %s', (_, options) => {
    expect(() => renderRobots(options)).toThrow(RangeError);
  });
});
