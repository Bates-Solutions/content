export interface RobotsOptions {
  /** Absolute URLs of the sitemap or sitemap index files. */
  sitemaps?: readonly string[] | undefined;
  /** Paths crawlers should stay out of, such as `/admin`. */
  disallow?: readonly string[] | undefined;
  /** Paths to allow inside a disallowed one. */
  allow?: readonly string[] | undefined;
}

/**
 * Characters a robots.txt value can't hold as written: line breaks and other
 * controls, C0 and C1 (some parsers split lines on NEL, U+0085), would start
 * a new rule, whitespace ends the value early in some parsers, and `#` starts
 * a comment (RFC 9309), which would cut a rule short and make it broader.
 * Percent-encode them (`%20`, `%23`) instead.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\s\u0000-\u001f\u007f-\u009f#]/;

/**
 * A robots.txt with one group for every crawler, allowing everything not
 * disallowed, and a `Sitemap:` line per sitemap. Throws a RangeError for a
 * path that doesn't start with `/`, or any value with whitespace, a control
 * character or `#` in it.
 */
export function renderRobots(options: RobotsOptions = {}): string {
  const lines = ['User-agent: *'];
  const rules = (name: string, paths: readonly string[] | undefined): void => {
    for (const path of paths ?? []) {
      if (!path.startsWith('/') || UNSAFE.test(path)) {
        throw new RangeError(
          `robots.txt paths start with / and have no whitespace, control characters or #, got ${JSON.stringify(path)}`
        );
      }
      lines.push(`${name}: ${path}`);
    }
  };
  rules('Allow', options.allow);
  rules('Disallow', options.disallow);
  if (lines.length === 1) lines.push('Allow: /');
  const sitemaps = options.sitemaps ?? [];
  if (sitemaps.length > 0) lines.push('');
  for (const url of sitemaps) {
    if (!/^https?:\/\//i.test(url) || UNSAFE.test(url)) {
      throw new RangeError(`Sitemap URLs are absolute http(s) URLs, got ${JSON.stringify(url)}`);
    }
    lines.push(`Sitemap: ${url}`);
  }
  return `${lines.join('\n')}\n`;
}
