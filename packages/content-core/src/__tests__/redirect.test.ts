import { describe, expect, it } from 'vitest';
import {
  MAX_REDIRECT_HOPS,
  MAX_REDIRECT_LENGTH,
  isTemporaryRedirect,
  type RedirectRule,
  type RedirectStatus,
  normalizePath,
  planRedirect,
  redirectSchema,
  sitePath,
} from '../redirect.js';

describe('normalizePath', () => {
  it.each([
    ['/', '/'],
    ['/old-post', '/old-post'],
    ['/old-post/', '/old-post'],
    ['/a//b///c/', '/a/b/c'],
    ['/a/./b/../c', '/a/c'],
    ['/../a', '/a'],
    ['/Old-Post', '/Old-Post'],
    ['/caf%C3%A9', '/caf%C3%A9'],
    ['/café', '/caf%C3%A9'],
    ['/caf%c3%a9', '/caf%C3%A9'],
    ['/a b', '/a%20b'],
    ['/a%2Fb', '/a%2Fb'],
    ['/post?b=2&a=1', '/post?a=1&b=2'],
    ['/post?q=a+b&q=c', '/post?q=a%20b&q=c'],
    ['/post?b&a=', '/post?a=&b='],
    ['/post?&&a=1', '/post?a=1'],
    ['/post?', '/post'],
    ['/post#top', '/post'],
    ['/post/?p=1#x', '/post?p=1'],
    ['/?p=123', '/?p=123'],
  ])('%s → %s', (input, expected) => {
    expect(normalizePath(input)).toBe(expected);
    expect(normalizePath(expected)).toBe(expected);
  });

  it.each([
    [''],
    ['post'],
    ['//evil.example.com/x'],
    ['https://example.com/x'],
    ['/a\\b'],
    ['/\\evil.example.com'],
    ['/a\nb'],
    ['/a\u0000b'],
    ['/a%E0%A4%A'],
    ['/post?a=%E0%A4%A'],
    ['/a\uD800'],
    ['/a?x=\uDC00'],
    ['/a?\uDC00=1'],
    [`/${'a'.repeat(MAX_REDIRECT_LENGTH)}`],
  ])('refuses %j', (input) => {
    expect(normalizePath(input)).toBeUndefined();
  });
});

describe('redirectSchema', () => {
  const base = {
    from: '/old',
    to: '/new',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };

  it('defaults the status to 301', () => {
    expect(redirectSchema.parse(base).status).toBe(301);
  });

  it.each([301, 302, 307, 308])('accepts status %i', (status) => {
    expect(redirectSchema.safeParse({ ...base, status }).success).toBe(true);
  });

  it.each([200, 303, 404, '301'])('refuses status %j', (status) => {
    expect(redirectSchema.safeParse({ ...base, status }).success).toBe(false);
  });

  it.each([
    ['https://other.example.com/page', true],
    ['http://other.example.com/', true],
    ['/new?a=1', true],
    ['/new/', false],
    ['/new?b=1&a=2', false],
    ['https://other.example.com', true],
    ['https://other.example.com:8443/x?a=1', true],
    ['https://', false],
    ['https://exa mple.com/', false],
    ['https://example.com/a\\b', false],
    ['https://example.com/%E6%97%A5', true],
    ['https://xn--nxasmq6b.example/', true],
    ['http://127.0.0.1:8080/x', true],
    ['https://example.com/\u65e5', false],
    ['https://example.com/a\u0085b', false],
    ['https://./x', false],
    ['https://a..b/x', false],
    ['https://-a.example/x', false],
    ['https://example.com:0/x', false],
    ['https://example.com:99999/x', false],
    ['javascript:alert(1)', false],
    ['ftp://example.com/x', false],
  ])('target %s valid: %s', (to, valid) => {
    expect(redirectSchema.safeParse({ ...base, to }).success).toBe(valid);
  });

  it('fails, without throwing, on unpaired surrogates', () => {
    expect(redirectSchema.safeParse({ ...base, from: '/a\uD800' }).success).toBe(false);
    expect(redirectSchema.safeParse({ ...base, to: '/a?x=\uDC00' }).success).toBe(false);
  });

  it('allows a fragment only on an absolute URL target', () => {
    expect(redirectSchema.safeParse({ ...base, to: '/new#section' }).success).toBe(false);
    expect(
      redirectSchema.safeParse({ ...base, to: 'https://example.com/new#section' }).success
    ).toBe(true);
  });

  it('requires a normalized from path', () => {
    expect(redirectSchema.safeParse({ ...base, from: '/old/' }).success).toBe(false);
    expect(redirectSchema.safeParse({ ...base, from: 'https://example.com/old' }).success).toBe(
      false
    );
  });
});

describe('isTemporaryRedirect', () => {
  it.each([
    [301, false],
    [302, true],
    [307, true],
    [308, false],
  ] as const)('%i temporary: %s', (status, temporary) => {
    expect(isTemporaryRedirect(status)).toBe(temporary);
  });
});

describe('planRedirect', () => {
  const rule = (from: string, to: string, status: RedirectStatus = 301): RedirectRule => ({
    from,
    to,
    status,
  });

  /** A store of redirects; `reads` lists every path looked up. */
  function store(...rules: RedirectRule[]) {
    const byPath = new Map(rules.map((stored) => [stored.from, stored]));
    const reads: string[] = [];
    const lookup = (from: string) => {
      reads.push(from);
      return Promise.resolve(byPath.get(from));
    };
    return { lookup, reads };
  }

  const plan = (next: RedirectRule, stored: RedirectRule[] = [], incoming: RedirectRule[] = []) =>
    planRedirect(next, store(...stored).lookup, incoming);

  it('stores a plain redirect', async () => {
    expect(await plan(rule('/a', '/b'))).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [],
    });
  });

  it.each([301, 308] as const)('collapses through a permanent %i target', async (status) => {
    expect(await plan(rule('/a', '/b'), [rule('/b', '/c', status)])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/c'),
      rewrites: [],
    });
  });

  it('rewrites redirects into the path: X→A stored, A→B rewrites X→B', async () => {
    const incoming = [
      { ...rule('/x', '/a', 302), rev: 4 },
      { ...rule('/y', '/a'), rev: 1 },
    ];
    expect(await planRedirect(rule('/a', '/b'), store().lookup, incoming)).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [
        { from: '/x', to: '/b', status: 302, rev: 4 },
        { from: '/y', to: '/b', status: 301, rev: 1 },
      ],
    });
  });

  it('collapses both ways at once', async () => {
    expect(await plan(rule('/a', '/b'), [rule('/b', '/c')], [rule('/x', '/a')])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/c'),
      rewrites: [rule('/x', '/c')],
    });
  });

  it('ignores incoming redirects that do not point at the path, and the path itself', async () => {
    expect(await plan(rule('/a', '/b'), [], [rule('/x', '/q'), rule('/a', '/a')])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [],
    });
  });

  it('keeps the new status and ignores a lookup result for another path', async () => {
    const lookup = () => rule('/z', '/c');
    expect(await planRedirect(rule('/a', '/b', 308), lookup, [])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b', 308),
      rewrites: [],
    });
  });

  it('never looks up an absolute URL target', async () => {
    const { lookup, reads } = store();
    const target = 'https://other.example.com/b';
    expect(await planRedirect(rule('/a', target), lookup, [rule('/x', '/a')])).toStrictEqual({
      ok: true,
      redirect: rule('/a', target),
      rewrites: [rule('/x', target)],
    });
    expect(reads).toStrictEqual([]);
  });

  it('refuses a redirect to itself', async () => {
    expect(await plan(rule('/a', '/a'))).toStrictEqual({ ok: false, error: 'self' });
  });

  it('refuses a loop through the target: B→A stored, A→B', async () => {
    expect(await plan(rule('/a', '/b'), [rule('/b', '/a')], [rule('/b', '/a')])).toStrictEqual({
      ok: false,
      error: 'loop',
    });
  });

  it('refuses a loop through a chain of temporary redirects', async () => {
    const stored = [rule('/a', '/b', 302), rule('/b', '/c', 307)];
    expect(await plan(rule('/c', '/a'), stored, [rule('/b', '/c', 307)])).toStrictEqual({
      ok: false,
      error: 'loop',
    });
  });

  it('refuses a rewrite that would point at itself', async () => {
    // X→A arrives as incoming, but the lookup does not find X: A→X would leave X→X.
    expect(await plan(rule('/a', '/x'), [], [rule('/x', '/a')])).toStrictEqual({
      ok: false,
      error: 'loop',
    });
  });

  it.each([302, 307] as const)('keeps a %i target as a separate hop', async (status) => {
    // /sale is a temporary redirect to a campaign; /sales-2025 is retired for good.
    const stored = [rule('/sale', '/black-friday', status)];
    expect(await plan(rule('/sales-2025', '/sale'), stored)).toStrictEqual({
      ok: true,
      redirect: rule('/sales-2025', '/sale'),
      rewrites: [],
    });
  });

  it.each([302, 307] as const)(
    'leaves redirects into a %i redirect as they are',
    async (status) => {
      // /plans was retired into /pricing; /pricing is down for maintenance for now.
      const stored = [rule('/plans', '/pricing')];
      expect(
        await plan(rule('/pricing', '/maintenance', status), stored, [rule('/plans', '/pricing')])
      ).toStrictEqual({
        ok: true,
        redirect: rule('/pricing', '/maintenance', status),
        rewrites: [],
      });
    }
  );

  it('allows two temporary redirects in a row', async () => {
    expect(await plan(rule('/a', '/b', 302), [rule('/b', '/c', 307)])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b', 302),
      rewrites: [],
    });
  });

  it('lets a temporary redirect end a permanent chain', async () => {
    expect(await plan(rule('/a', '/b', 302), [rule('/b', '/c')])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/c', 302),
      rewrites: [],
    });
  });

  it('rewrites into the end of a collapse that a temporary hop follows', async () => {
    // B→C permanent, then C→D temporary: A→B stores A→C and X→A becomes X→C.
    const stored = [rule('/b', '/c'), rule('/c', '/d', 302)];
    expect(await plan(rule('/a', '/b'), stored, [rule('/x', '/a')])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/c'),
      rewrites: [rule('/x', '/c')],
    });
  });

  /** Temporary redirects /p1→/p2→…→/p{n+1}. */
  const temporaryChain = (n: number) =>
    Array.from({ length: n }, (_, i) => rule(`/p${String(i + 1)}`, `/p${String(i + 2)}`, 302));

  it(`allows a request ${String(MAX_REDIRECT_HOPS)} hops, and no more`, async () => {
    const ahead = MAX_REDIRECT_HOPS - 1;
    const fits = store(...temporaryChain(ahead));
    expect(await planRedirect(rule('/a', '/p1'), fits.lookup, [])).toMatchObject({ ok: true });
    expect(fits.reads).toHaveLength(MAX_REDIRECT_HOPS);
    const over = store(...temporaryChain(ahead + 1));
    expect(await planRedirect(rule('/a', '/p1'), over.lookup, [])).toStrictEqual({
      ok: false,
      error: 'too_long',
    });
  });

  it('counts the collapsed hop once and reads at most one path more', async () => {
    const ahead = MAX_REDIRECT_HOPS - 1;
    const stored = [rule('/b', '/p1'), ...temporaryChain(ahead)];
    const fits = store(...stored);
    expect(await planRedirect(rule('/a', '/b'), fits.lookup, [])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/p1'),
      rewrites: [],
    });
    expect(fits.reads).toHaveLength(MAX_REDIRECT_HOPS + 1);
    const cyclic = store(rule('/b', '/c', 302), rule('/c', '/b', 302));
    expect(await planRedirect(rule('/a', '/b'), cyclic.lookup, [])).toStrictEqual({
      ok: false,
      error: 'too_long',
    });
    expect(cyclic.reads.length).toBeLessThanOrEqual(MAX_REDIRECT_HOPS + 1);
  });

  it('does not count redirects further up the chain', async () => {
    // Y→X is kept while X→A is temporary; a permanent A→B then rewrites X→A
    // to X→B, and Y's chain grows past the limit unchecked.
    const ahead = temporaryChain(MAX_REDIRECT_HOPS - 1).map((stored) => ({
      ...stored,
      from: stored.from.replace('/p1', '/b'),
    }));
    const stored = [...ahead, rule('/x', '/a', 302), rule('/y', '/x')];
    expect(await plan(rule('/a', '/b'), stored, [rule('/x', '/a', 302)])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [rule('/x', '/b', 302)],
    });
  });

  it('accepts a lookup that answers synchronously', async () => {
    const lookup = (from: string) => (from === '/b' ? rule('/b', '/c') : undefined);
    expect(await planRedirect(rule('/a', '/b'), lookup, [])).toMatchObject({
      ok: true,
      redirect: rule('/a', '/c'),
    });
  });
});

describe('sitePath', () => {
  const origin = 'https://site.example';

  it.each([
    ['https://Site.EXAMPLE/New/?b=2&a=1#top', '/New?a=1&b=2'],
    ['https://site.example', '/'],
    ['https://site.example?p=1', '/?p=1'],
    ['http://site.example/x', '/x'],
    ['https://site.example:443/x', '/x'],
    ['http://site.example:80/x', '/x'],
  ])('reads %s as %s', (url, path) => {
    expect(sitePath(url, origin)).toBe(path);
  });

  it.each([
    'https://other.example/x',
    'https://www.site.example/x',
    'https://site.example.evil.example/x',
    'https://site.example:8443/x',
    '/x',
    'site.example/x',
    'https://site.example/a b',
  ])('leaves %s off the site', (url) => {
    expect(sitePath(url, origin)).toBeUndefined();
  });

  it('matches any of several origins', () => {
    const origins = ['https://site.example', 'https://www.site.example'];
    expect(sitePath('https://www.site.example/a', origins)).toBe('/a');
    expect(sitePath('https://site.example/a', origins)).toBe('/a');
    expect(sitePath('https://cdn.site.example/a', origins)).toBeUndefined();
    expect(() => sitePath('https://site.example/a', [])).toThrow(RangeError);
    expect(() => sitePath('https://site.example/a', [origins[0] ?? '', 'bad'])).toThrow(RangeError);
  });

  it('matches an origin with a port or a trailing slash', () => {
    expect(sitePath('http://localhost:3000/x', 'http://localhost:3000/')).toBe('/x');
    expect(sitePath('http://localhost/x', 'http://localhost:3000')).toBeUndefined();
  });

  it.each(['site.example', 'https://site.example/blog', 'https://site.example?x=1', ''])(
    'throws on the origin %j',
    (bad) => {
      expect(() => sitePath('https://site.example/x', bad)).toThrow(RangeError);
    }
  );
});
