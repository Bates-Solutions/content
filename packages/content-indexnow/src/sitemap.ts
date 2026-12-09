/** One `<url>` entry: its location and `<lastmod>`, when present. */
export interface SitemapEntry {
  loc: string;
  lastmod?: string | undefined;
}

export interface ParsedSitemap {
  /** `<url>` entries of a urlset. */
  urls: SitemapEntry[];
  /** `<sitemap>` locations of a sitemap index, for the caller to fetch. */
  sitemaps: string[];
}

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

/**
 * Reads a sitemap or sitemap index. A small tag scanner rather than an XML
 * parser: sitemaps are machine-written and flat, and this keeps the package
 * free of dependencies.
 */
export function parseSitemap(xml: string): ParsedSitemap {
  const urls: SitemapEntry[] = [];
  for (const block of blocks(xml, 'url')) {
    const loc = tag(block, 'loc');
    if (loc !== undefined) urls.push({ loc, lastmod: tag(block, 'lastmod') });
  }
  const sitemaps: string[] = [];
  for (const block of blocks(xml, 'sitemap')) {
    const loc = tag(block, 'loc');
    if (loc !== undefined) sitemaps.push(loc);
  }
  return { urls, sitemaps };
}

export interface SitemapDiff {
  added: string[];
  /** In both, with a different `<lastmod>`. */
  changed: string[];
  removed: string[];
}

/**
 * Compares the deployed sitemap with the new one. Removed URLs are reported
 * too: IndexNow wants deletions, so engines recrawl them and drop them on a 404.
 */
export function diffSitemaps(previous: SitemapEntry[], next: SitemapEntry[]): SitemapDiff {
  const before = new Map(previous.map((e) => [e.loc, e.lastmod]));
  const after = new Map(next.map((e) => [e.loc, e.lastmod]));
  const added: string[] = [];
  const changed: string[] = [];
  for (const [loc, lastmod] of after) {
    if (!before.has(loc)) added.push(loc);
    else if (before.get(loc) !== lastmod) changed.push(loc);
  }
  const removed = [...before.keys()].filter((loc) => !after.has(loc));
  return { added, changed, removed };
}

function* blocks(xml: string, name: string): Generator<string> {
  const pattern = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'g');
  for (const match of xml.matchAll(pattern)) yield match[1] ?? '';
}

function tag(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(block);
  if (match?.[1] === undefined) return undefined;
  const text = match[1]
    .trim()
    .replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')
    .replace(/&(?:amp|lt|gt|quot|apos);/g, (entity) => ENTITIES[entity] ?? entity);
  return text === '' ? undefined : text;
}
