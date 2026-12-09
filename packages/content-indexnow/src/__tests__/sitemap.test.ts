import { describe, expect, it } from 'vitest';
import { diffSitemaps, parseSitemap } from '../sitemap.js';

describe('parseSitemap', () => {
  it('reads url entries, entities and CDATA', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://www.example.com/</loc><lastmod>2026-12-01</lastmod></url>
  <url>
    <loc> https://www.example.com/search?a=1&amp;b=2 </loc>
  </url>
  <url><loc><![CDATA[https://www.example.com/c]]></loc></url>
  <url><lastmod>2026-12-01</lastmod></url>
</urlset>`;
    expect(parseSitemap(xml)).toStrictEqual({
      urls: [
        { loc: 'https://www.example.com/', lastmod: '2026-12-01' },
        { loc: 'https://www.example.com/search?a=1&b=2', lastmod: undefined },
        { loc: 'https://www.example.com/c', lastmod: undefined },
      ],
      sitemaps: [],
    });
  });

  it('reads a sitemap index', () => {
    const xml = `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://www.example.com/sitemap-posts.xml</loc></sitemap>
  <sitemap><loc>https://www.example.com/sitemap-pages.xml</loc><lastmod>2026-12-01</lastmod></sitemap>
</sitemapindex>`;
    expect(parseSitemap(xml)).toStrictEqual({
      urls: [],
      sitemaps: [
        'https://www.example.com/sitemap-posts.xml',
        'https://www.example.com/sitemap-pages.xml',
      ],
    });
  });
});

describe('diffSitemaps', () => {
  it('reports added, changed and removed URLs', () => {
    const previous = [
      { loc: 'https://e.com/same', lastmod: '2026-01-01' },
      { loc: 'https://e.com/edited', lastmod: '2026-01-01' },
      { loc: 'https://e.com/gone', lastmod: '2026-01-01' },
    ];
    const next = [
      { loc: 'https://e.com/same', lastmod: '2026-01-01' },
      { loc: 'https://e.com/edited', lastmod: '2026-02-01' },
      { loc: 'https://e.com/new' },
    ];
    expect(diffSitemaps(previous, next)).toStrictEqual({
      added: ['https://e.com/new'],
      changed: ['https://e.com/edited'],
      removed: ['https://e.com/gone'],
    });
  });
});
