import { afterEach, describe, expect, it, vi } from 'vitest';
import { type IndexNowConfig, MAX_URLS_PER_REQUEST, keyFile, submitUrls } from '../submit.js';

const KEY = '0123456789abcdef0123456789abcdef';

function config(
  responses: (number | Error)[],
  extra: Partial<IndexNowConfig> = {}
): { config: IndexNowConfig; fetch: ReturnType<typeof vi.fn>; sleep: ReturnType<typeof vi.fn> } {
  const queue = [...responses];
  const fetchMock = vi.fn((_url: string, _init: RequestInit) => {
    const next = queue.shift() ?? 200;
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve(new Response(null, { status: next }));
  });
  const sleep = vi.fn(() => Promise.resolve());
  return {
    config: {
      key: KEY,
      host: 'www.example.com',
      fetch: fetchMock as unknown as typeof fetch,
      sleep,
      ...extra,
    },
    fetch: fetchMock,
    sleep,
  };
}

function sentBody(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

describe('submitUrls', () => {
  it('posts host, key and the URL list to the IndexNow endpoint', async () => {
    const { config: c, fetch } = config([202]);
    const result = await submitUrls(c, ['https://www.example.com/a', 'https://www.example.com/b']);
    expect(result).toStrictEqual({
      submitted: 2,
      failed: 0,
      skipped: 0,
      batches: [{ urls: 2, ok: true, status: 202, attempts: 1 }],
    });
    expect(fetch.mock.calls[0]?.[0]).toBe('https://api.indexnow.org/indexnow');
    expect(sentBody(fetch)).toStrictEqual({
      host: 'www.example.com',
      key: KEY,
      urlList: ['https://www.example.com/a', 'https://www.example.com/b'],
    });
  });

  it('includes keyLocation when given', async () => {
    const { config: c, fetch } = config([200], { keyLocation: 'https://www.example.com/k.txt' });
    await submitUrls(c, ['https://www.example.com/a']);
    expect(sentBody(fetch)['keyLocation']).toBe('https://www.example.com/k.txt');
  });

  it('skips URLs on other hosts, bad URLs and duplicates', async () => {
    const { config: c, fetch } = config([200]);
    const result = await submitUrls(c, [
      'https://www.example.com/a',
      'https://WWW.EXAMPLE.COM/a',
      'https://www.example.com/a',
      'https://evil.example.net/a',
      'javascript:alert(1)',
      'not a url',
    ]);
    expect(result.submitted).toBe(2);
    expect(result.skipped).toBe(4);
    expect(sentBody(fetch)['urlList']).toStrictEqual([
      'https://www.example.com/a',
      'https://WWW.EXAMPLE.COM/a',
    ]);
  });

  it('batches at the protocol limit', async () => {
    const { config: c, fetch } = config([200, 200]);
    const urls = Array.from(
      { length: MAX_URLS_PER_REQUEST + 5 },
      (_, i) => `https://www.example.com/${String(i)}`
    );
    const result = await submitUrls(c, urls);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((sentBody(fetch, 0)['urlList'] as string[]).length).toBe(MAX_URLS_PER_REQUEST);
    expect((sentBody(fetch, 1)['urlList'] as string[]).length).toBe(5);
    expect(result.submitted).toBe(MAX_URLS_PER_REQUEST + 5);
  });

  it('retries 429, 5xx and network errors with backoff, then succeeds', async () => {
    const { config: c, fetch, sleep } = config([429, 503, new Error('socket hang up'), 200]);
    const result = await submitUrls(c, ['https://www.example.com/a']);
    expect(result.submitted).toBe(1);
    expect(result.batches[0]?.attempts).toBe(4);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls.map((call: unknown[]) => call[0])).toStrictEqual([1000, 2000, 4000]);
  });

  it('honours Retry-After, capped at a minute', async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const responses = [
      new Response(null, { status: 429, headers: { 'Retry-After': '5' } }),
      new Response(null, { status: 429, headers: { 'Retry-After': '3600' } }),
      new Response(null, { status: 200 }),
    ];
    const fetchMock = vi.fn(() => Promise.resolve(responses.shift()));
    await submitUrls(
      {
        key: KEY,
        host: 'www.example.com',
        fetch: fetchMock as unknown as typeof fetch,
        sleep,
        deadlineMs: 120_000,
      },
      ['https://www.example.com/a']
    );
    expect(sleep.mock.calls.map((call: unknown[]) => call[0])).toStrictEqual([5000, 60_000]);
  });

  it('does not retry a rejected key or host', async () => {
    const { config: c, fetch } = config([403]);
    const result = await submitUrls(c, ['https://www.example.com/a']);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ submitted: 0, failed: 1 });
    expect(result.batches[0]).toMatchObject({ ok: false, status: 403, error: 'HTTP 403' });
  });

  it('gives up after the retries and reports the failure', async () => {
    const { config: c, fetch } = config([500, 500, 500, 500, 500], { retries: 2 });
    const result = await submitUrls(c, ['https://www.example.com/a']);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.failed).toBe(1);
  });

  it('never throws, even when fetch throws synchronously', async () => {
    const throwing = vi.fn(() => {
      throw new TypeError('fetch is broken');
    });
    const result = await submitUrls(
      {
        key: KEY,
        host: 'www.example.com',
        fetch: throwing,
        sleep: () => Promise.resolve(),
        retries: 0,
      },
      ['https://www.example.com/a']
    );
    expect(result).toMatchObject({ submitted: 0, failed: 1 });
  });

  it('sends nothing when disabled', async () => {
    const { config: c, fetch } = config([200], { enabled: false });
    const result = await submitUrls(c, ['https://www.example.com/a']);
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toStrictEqual({ submitted: 0, failed: 0, skipped: 1, batches: [] });
  });

  it('sends nothing with a malformed key', async () => {
    const { config: c, fetch } = config([200], { key: 'short' });
    const result = await submitUrls(c, ['https://www.example.com/a']);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });
});

describe('submitUrls time limits', () => {
  const hanging = () =>
    vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => undefined));

  /** A clock that only moves when the test or a sleep moves it. */
  function clock() {
    let t = 0;
    return {
      now: () => t,
      advance: (ms: number) => {
        t += ms;
      },
      sleep: vi.fn((ms: number) => {
        t += ms;
        return Promise.resolve();
      }),
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('aborts a request that runs past timeoutMs and retries it', async () => {
    const fetchMock = hanging();
    const result = await submitUrls(
      {
        key: KEY,
        host: 'www.example.com',
        fetch: fetchMock as unknown as typeof fetch,
        sleep: () => Promise.resolve(),
        retries: 1,
        timeoutMs: 20,
      },
      ['https://www.example.com/a']
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ submitted: 0, failed: 1 });
    expect(result.batches[0]).toMatchObject({
      ok: false,
      attempts: 2,
      error: 'no response within 20 ms',
    });
    const signal = fetchMock.mock.calls[0]?.[1].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
  });

  it('defaults to a 10 s request timeout, also for values that are not positive', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    for (const timeoutMs of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { config: c } = config([202], { timeoutMs });
      await submitUrls(c, ['https://www.example.com/a']);
    }
    expect(timeout.mock.calls.map((call) => call[0])).toStrictEqual(Array(5).fill(10_000));
  });

  it('never lets a request outlive the deadline', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const t = clock();
    const { config: c } = config([202], { now: t.now, deadlineMs: 4000, timeoutMs: 10_000 });
    await submitUrls(c, ['https://www.example.com/a']);
    expect(timeout).toHaveBeenCalledWith(4000);
  });

  it('stops retrying when the backoff would end past the deadline', async () => {
    const t = clock();
    const { config: c, fetch } = config([503, 503, 503, 503], {
      now: t.now,
      sleep: t.sleep,
      retryDelayMs: 1000,
      deadlineMs: 2500,
    });
    const result = await submitUrls(c, ['https://www.example.com/a']);
    // Tries at 0 and 1000 ms; the next backoff (2000 ms) would end at 3000.
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(t.sleep.mock.calls.map((call) => call[0])).toStrictEqual([1000]);
    expect(result.batches[0]).toStrictEqual({
      urls: 1,
      ok: false,
      status: 503,
      attempts: 2,
      error: 'HTTP 503; no retry, deadline of 2500 ms reached',
    });
  });

  it('fails the batches left at the deadline without sending them', async () => {
    const t = clock();
    const fetchMock = vi.fn((_url: string, _init: RequestInit) => {
      t.advance(3000);
      return Promise.resolve(new Response(null, { status: 202 }));
    });
    const urls = Array.from(
      { length: MAX_URLS_PER_REQUEST + 1 },
      (_, i) => `https://www.example.com/${String(i)}`
    );
    const log = vi.fn();
    const result = await submitUrls(
      {
        key: KEY,
        host: 'www.example.com',
        fetch: fetchMock as unknown as typeof fetch,
        now: t.now,
        deadlineMs: 2000,
        log,
      },
      urls
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual({
      submitted: MAX_URLS_PER_REQUEST,
      failed: 1,
      skipped: 0,
      batches: [
        { urls: MAX_URLS_PER_REQUEST, ok: true, status: 202, attempts: 1 },
        { urls: 1, ok: false, attempts: 0, error: 'deadline of 2000 ms reached' },
      ],
    });
    expect(log).toHaveBeenCalledWith(
      'IndexNow could not submit 1 URL(s): deadline of 2000 ms reached'
    );
  });

  it('keeps the whole submission within a real deadline', async () => {
    const fetchMock = hanging();
    const started = Date.now();
    const result = await submitUrls(
      {
        key: KEY,
        host: 'www.example.com',
        fetch: fetchMock as unknown as typeof fetch,
        retries: 10,
        retryDelayMs: 1,
        timeoutMs: 1000,
        deadlineMs: 60,
      },
      ['https://www.example.com/a']
    );
    expect(Date.now() - started).toBeLessThan(500);
    expect(result).toMatchObject({ submitted: 0, failed: 1 });
  });
});

describe('keyFile', () => {
  it('serves the key at /<key>.txt', () => {
    expect(keyFile(KEY)).toStrictEqual({ path: `/${KEY}.txt`, body: KEY });
  });
});
