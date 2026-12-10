import { describe, expect, it, vi } from 'vitest';
import { type Io, main } from '../cli.js';

const KEY = '0123456789abcdef';

const sitemap = (...urls: [string, string?][]) =>
  `<urlset>${urls
    .map(
      ([loc, lastmod]) =>
        `<url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`
    )
    .join('')}</urlset>`;

function io(files: Record<string, string>, remote: Record<string, string | number> = {}) {
  const lines: string[] = [];
  const posts: string[][] = [];
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts.push((JSON.parse(init.body as string) as { urlList: string[] }).urlList);
      return Promise.resolve(new Response(null, { status: 202 }));
    }
    const body = remote[url];
    if (body === undefined || typeof body === 'number') {
      return Promise.resolve(new Response('', { status: body ?? 404 }));
    }
    return Promise.resolve(new Response(body, { status: 200 }));
  });
  const value = (argv: string[], env: Record<string, string> = {}): Io => ({
    argv,
    env: { INDEXNOW_KEY: KEY, ...env },
    fetch: fetchMock as unknown as typeof fetch,
    readFile: (file) => {
      const content = files[file];
      return content === undefined
        ? Promise.reject(new Error(`ENOENT ${file}`))
        : Promise.resolve(content);
    },
    out: (line) => lines.push(line),
  });
  return { value, lines, posts };
}

describe('content-indexnow CLI', () => {
  it('submits added, changed and removed URLs from a sitemap diff', async () => {
    const t = io(
      {
        'dist/sitemap.xml': sitemap(
          ['https://www.example.com/a', '2026-01-01'],
          ['https://www.example.com/b', '2026-02-01'],
          ['https://www.example.com/new']
        ),
      },
      {
        'https://www.example.com/sitemap.xml': sitemap(
          ['https://www.example.com/a', '2026-01-01'],
          ['https://www.example.com/b', '2026-01-01'],
          ['https://www.example.com/gone']
        ),
      }
    );
    const code = await main(
      t.value([
        '--host',
        'www.example.com',
        '--sitemap',
        'dist/sitemap.xml',
        '--previous',
        'https://www.example.com/sitemap.xml',
      ])
    );
    expect(code).toBe(0);
    expect(t.posts).toStrictEqual([
      ['https://www.example.com/new', 'https://www.example.com/b', 'https://www.example.com/gone'],
    ]);
    expect(t.lines).toContain('IndexNow: 1 added, 1 changed, 1 removed');
  });

  it('treats a missing previous sitemap as a first deploy', async () => {
    const t = io({ 'dist/sitemap.xml': sitemap(['https://www.example.com/a']) });
    await main(
      t.value([
        '--host',
        'www.example.com',
        '--sitemap',
        'dist/sitemap.xml',
        '--previous',
        'https://www.example.com/sitemap.xml',
      ])
    );
    expect(t.posts).toStrictEqual([['https://www.example.com/a']]);
    expect(t.lines.some((l) => l.includes('no previous sitemap'))).toBe(true);
  });

  it('reads a local sitemap index from beside it', async () => {
    const t = io({
      'dist/sitemap.xml':
        '<sitemapindex><sitemap><loc>https://www.example.com/sitemap-posts.xml</loc></sitemap></sitemapindex>',
      'dist/sitemap-posts.xml': sitemap(['https://www.example.com/post']),
    });
    await main(t.value(['--host', 'www.example.com', '--sitemap', 'dist/sitemap.xml']));
    expect(t.posts).toStrictEqual([['https://www.example.com/post']]);
  });

  it('submits a URL list, ignoring blanks and comments', async () => {
    const t = io({
      'urls.txt': '# changed\nhttps://www.example.com/a\n\nhttps://www.example.com/b\r\n',
    });
    await main(t.value(['--host', 'www.example.com', '--urls', 'urls.txt']));
    expect(t.posts).toStrictEqual([['https://www.example.com/a', 'https://www.example.com/b']]);
  });

  it('sends nothing with --noop or INDEXNOW_NOOP=1', async () => {
    const t = io({ 'urls.txt': 'https://www.example.com/a' });
    expect(await main(t.value(['--host', 'www.example.com', '--urls', 'urls.txt', '--noop']))).toBe(
      0
    );
    await main(
      t.value(['--host', 'www.example.com', '--urls', 'urls.txt'], { INDEXNOW_NOOP: '1' })
    );
    expect(t.posts).toStrictEqual([]);
    expect(t.lines.filter((l) => l.startsWith('IndexNow no-op'))).toHaveLength(2);
  });

  it('lists only the URLs a real run would send with --noop', async () => {
    const t = io({
      'urls.txt':
        'https://www.example.com/a\nhttps://other.example.net/b\nhttps://www.example.com/a',
    });
    await main(t.value(['--host', 'www.example.com', '--urls', 'urls.txt', '--noop']));
    expect(t.lines).toStrictEqual([
      'IndexNow no-op: would submit 1 URL(s) for www.example.com (2 skipped: off host or repeated)',
      '  https://www.example.com/a',
    ]);
  });

  it('exits 0 on a failed submission unless --strict', async () => {
    const t = io({ 'urls.txt': 'https://www.example.com/a' });
    const args = ['--host', 'www.example.com', '--urls', 'urls.txt', '--key', 'bad'];
    expect(await main(t.value(args))).toBe(0);
    expect(await main(t.value([...args, '--strict']))).toBe(1);
  });

  it('exits 2 on a usage error', async () => {
    const t = io({});
    expect(await main(t.value(['--sitemap', 'x.xml']))).toBe(2);
    expect(await main(t.value(['--host', 'h', '--sitemap', 'a', '--urls', 'b']))).toBe(2);
    expect(await main(t.value(['--bogus']))).toBe(2);
    for (const flag of ['--timeout', '--deadline']) {
      for (const value of ['0', '-1', '1.5', 'abc', '']) {
        expect(await main(t.value(['--host', 'h', '--urls', 'u', flag, value]))).toBe(2);
      }
    }
  });

  it('passes --timeout and --deadline to the submission', async () => {
    // A frozen clock: the request timeout is capped at the time left before the
    // deadline, which a real clock shaves a millisecond off on a slow runner.
    vi.useFakeTimers({ toFake: ['Date'] });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      const t = io({ 'urls.txt': 'https://www.example.com/a' });
      const args = ['--host', 'www.example.com', '--urls', 'urls.txt'];
      expect(await main(t.value([...args, '--timeout', '7000']))).toBe(0);
      expect(await main(t.value([...args, '--timeout', '7000', '--deadline', '3000']))).toBe(0);
      expect(timeout.mock.calls.map((call) => call[0])).toStrictEqual([7000, 3000]);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  it('gives up on a sitemap download that runs past --timeout', async () => {
    const lines: string[] = [];
    const code = await main({
      argv: [
        '--host',
        'www.example.com',
        '--sitemap',
        'https://www.example.com/sitemap.xml',
        '--timeout',
        '20',
      ],
      env: { INDEXNOW_KEY: KEY },
      fetch: () => new Promise<Response>(() => undefined),
      readFile: () => Promise.reject(new Error('unused')),
      out: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    expect(lines).toStrictEqual([
      'Could not read input: https://www.example.com/sitemap.xml: no response within 20 ms',
    ]);
  });
});
