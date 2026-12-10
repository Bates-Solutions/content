import { describe, expect, it } from 'vitest';
import {
  MAX_REDIRECT_LENGTH,
  isTemporaryRedirect,
  type RedirectRule,
  normalizePath,
  planRedirect,
  redirectSchema,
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
  const rule = (from: string, to: string): RedirectRule => ({ from, to, status: 301 });

  it('stores a plain redirect', () => {
    expect(planRedirect(rule('/a', '/b'), undefined, [])).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [],
    });
  });

  it('collapses onto the target redirect: B→C stored, A→B stores A→C', () => {
    const plan = planRedirect(rule('/a', '/b'), rule('/b', '/c'), []);
    expect(plan).toStrictEqual({ ok: true, redirect: rule('/a', '/c'), rewrites: [] });
  });

  it('rewrites redirects into the path: X→A stored, A→B rewrites X→B', () => {
    const incoming = [
      { ...rule('/x', '/a'), status: 302 as const, rev: 4 },
      { ...rule('/y', '/a'), rev: 1 },
    ];
    expect(planRedirect(rule('/a', '/b'), undefined, incoming)).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/b'),
      rewrites: [
        { from: '/x', to: '/b', status: 302, rev: 4 },
        { from: '/y', to: '/b', status: 301, rev: 1 },
      ],
    });
  });

  it('collapses both ways at once', () => {
    const plan = planRedirect(rule('/a', '/b'), rule('/b', '/c'), [rule('/x', '/a')]);
    expect(plan).toStrictEqual({
      ok: true,
      redirect: rule('/a', '/c'),
      rewrites: [rule('/x', '/c')],
    });
  });

  it('ignores incoming redirects that do not point at the path, and the path itself', () => {
    const plan = planRedirect(rule('/a', '/b'), undefined, [rule('/x', '/q'), rule('/a', '/a')]);
    expect(plan).toStrictEqual({ ok: true, redirect: rule('/a', '/b'), rewrites: [] });
  });

  it('keeps the new status and ignores a target that is not for its path', () => {
    const plan = planRedirect({ ...rule('/a', '/b'), status: 308 }, rule('/z', '/c'), []);
    expect(plan).toStrictEqual({
      ok: true,
      redirect: { from: '/a', to: '/b', status: 308 },
      rewrites: [],
    });
  });

  it('never collapses an absolute URL target', () => {
    const plan = planRedirect(rule('/a', 'https://other.example.com/b'), undefined, [
      rule('/x', '/a'),
    ]);
    expect(plan).toStrictEqual({
      ok: true,
      redirect: rule('/a', 'https://other.example.com/b'),
      rewrites: [rule('/x', 'https://other.example.com/b')],
    });
  });

  it('refuses a redirect to itself', () => {
    expect(planRedirect(rule('/a', '/a'), undefined, [])).toStrictEqual({
      ok: false,
      error: 'self',
    });
  });

  it('refuses a loop through the target: B→A stored, A→B', () => {
    expect(planRedirect(rule('/a', '/b'), rule('/b', '/a'), [rule('/b', '/a')])).toStrictEqual({
      ok: false,
      error: 'loop',
    });
  });

  it('refuses to collapse through a temporary target', () => {
    for (const status of [302, 307] as const) {
      expect(planRedirect(rule('/a', '/b'), { ...rule('/b', '/c'), status }, [])).toStrictEqual({
        ok: false,
        error: 'temporary',
      });
    }
  });

  it('collapses through a permanent 308 target', () => {
    const plan = planRedirect(rule('/a', '/b'), { ...rule('/b', '/c'), status: 308 }, []);
    expect(plan).toStrictEqual({ ok: true, redirect: rule('/a', '/c'), rewrites: [] });
  });

  it('refuses a temporary redirect that others point at', () => {
    for (const status of [302, 307] as const) {
      expect(
        planRedirect({ ...rule('/a', '/b'), status }, undefined, [rule('/x', '/a')])
      ).toStrictEqual({ ok: false, error: 'temporary' });
    }
  });

  it('lets a temporary redirect end a permanent chain', () => {
    expect(planRedirect({ ...rule('/a', '/b'), status: 302 }, rule('/b', '/c'), [])).toStrictEqual({
      ok: true,
      redirect: { from: '/a', to: '/c', status: 302 },
      rewrites: [],
    });
    expect(planRedirect({ ...rule('/a', '/b'), status: 307 }, undefined, [])).toStrictEqual({
      ok: true,
      redirect: { from: '/a', to: '/b', status: 307 },
      rewrites: [],
    });
  });

  it('refuses a rewrite that would point at itself', () => {
    // X→A stored and no target found for X: A→X would leave X→X.
    expect(planRedirect(rule('/a', '/x'), undefined, [rule('/x', '/a')])).toStrictEqual({
      ok: false,
      error: 'loop',
    });
  });
});
