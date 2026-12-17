import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BatchGetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { MAX_REDIRECT_HOPS } from '@bates-solutions/content-core';
import type { RedirectStatus } from '@bates-solutions/content-core';
import type { StoreResult } from '../index.js';
import { createContentStore } from '../index.js';
import {
  DEFAULT_KEY_NAMES,
  pathPart,
  redirectKey,
  redirectListPartition,
  redirectTargetPartition,
} from '../keys.js';
import { redirectRepository } from '../redirects.js';
import type { RedirectRepository } from '../redirects.js';
import { createTable, documentClient, endpoint } from './table.js';

const T0 = '2026-12-10T12:00:00.000Z';
const T1 = '2026-12-10T13:00:00.000Z';
const ORIGIN = 'https://example.com';

let tableName = '';
let drop: () => Promise<void> = () => Promise.resolve();
let n = 0;

/** A fresh site prefix, so tests don't share redirects. */
function nextPrefix(): string {
  n += 1;
  return `redir${String(n)}`;
}

function site(options: { siteOrigins?: string[] } = {}): RedirectRepository {
  return createContentStore({
    client: documentClient(),
    tableName,
    prefix: nextPrefix(),
    ...options,
  }).redirects;
}

/** Redirects on `prefix` through `client`, with an optional lower transaction limit. */
function repoOn(
  prefix: string,
  client: DynamoDBDocumentClient,
  maxItems?: number
): RedirectRepository {
  return redirectRepository(
    { client, table: tableName, prefix, names: DEFAULT_KEY_NAMES },
    undefined,
    maxItems
  );
}

/** A client that runs `between` once, just before its first transaction. */
function racing(between: () => Promise<unknown>): DynamoDBDocumentClient {
  const real = documentClient();
  let pending: (() => Promise<unknown>) | undefined = between;
  return {
    send: async (command: unknown) => {
      if (pending !== undefined && command instanceof TransactWriteCommand) {
        const run = pending;
        pending = undefined;
        await run();
      }
      return real.send(command as PutCommand);
    },
  } as unknown as DynamoDBDocumentClient;
}

async function put(
  r: RedirectRepository,
  from: string,
  to: string,
  status?: RedirectStatus,
  now = T0
): ReturnType<RedirectRepository['put']> {
  return r.put({ from, to, status }, now);
}

/** The stored target and status of the redirect from `path`. */
async function at(r: RedirectRepository, path: string): Promise<string | undefined> {
  const found = await r.get(path);
  return found === undefined ? undefined : `${found.item.to} ${String(found.item.status)}`;
}

function errorOf(result: StoreResult<unknown>): string | undefined {
  return result.ok ? undefined : result.error;
}

describe.skipIf(endpoint === undefined)('path redirects (DynamoDB Local)', () => {
  beforeAll(async () => {
    ({ tableName, drop } = await createTable());
  });
  afterAll(async () => {
    await drop();
  });

  describe('put and get', () => {
    it('stores a redirect with its revision and times, and reads it back', async () => {
      const r = site();
      const result = await put(r, '/old', '/new');
      expect(result).toEqual({
        ok: true,
        value: {
          item: { from: '/old', to: '/new', status: 301, createdAt: T0, updatedAt: T0 },
          rev: 1,
          remaining: false,
        },
      });
      expect(await r.get('/old')).toEqual({
        item: { from: '/old', to: '/new', status: 301, createdAt: T0, updatedAt: T0 },
        rev: 1,
      });
    });

    it('normalizes both paths on put, and the path on get', async () => {
      const r = site();
      expect((await put(r, '/Old/?b=2&a=1#top', '/a/./new/')).ok).toBe(true);
      expect(await at(r, '/Old?a=1&b=2')).toBe('/a/new 301');
      expect(await at(r, '/Old/?b=2&a=1')).toBe('/a/new 301');
      expect(await at(r, '/%4Fld?a=1&b=2#x')).toBe('/a/new 301');
      // Case is kept, and the query is part of the path.
      expect(await r.get('/old?a=1&b=2')).toBeUndefined();
      expect(await r.get('/Old')).toBeUndefined();
    });

    it('returns undefined for a path that is not on the site', async () => {
      const r = site();
      expect(await r.get('https://example.com/old')).toBeUndefined();
      expect(await r.get('old')).toBeUndefined();
      expect(await r.get('/a\\b')).toBeUndefined();
    });

    it('refuses a from that is not a path, or a target that is neither path nor URL', async () => {
      const r = site();
      const badFrom = await put(r, 'https://example.com/old', '/new');
      expect(!badFrom.ok && badFrom.error === 'invalid' && badFrom.issues[0]?.path).toEqual([
        'from',
      ]);
      const badTo = await put(r, '/old', 'new');
      expect(!badTo.ok && badTo.error === 'invalid' && badTo.issues[0]?.path).toEqual(['to']);
      expect(errorOf(await r.put({ from: '/old', to: '/new', status: 303 as never }, T0))).toBe(
        'invalid'
      );
      expect(await r.get('/old')).toBeUndefined();
    });

    it('changes the status of a redirect, keeping when it was created', async () => {
      const r = site();
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      const changed = await put(r, '/a', '/b', 302, T1);
      expect(changed).toEqual({
        ok: true,
        value: {
          item: { from: '/a', to: '/b', status: 302, createdAt: T0, updatedAt: T1 },
          rev: 2,
          remaining: false,
        },
      });
      expect((await r.get('/a'))?.rev).toBe(2);
    });

    it('refuses a redirect to its own path', async () => {
      const r = site();
      expect(errorOf(await put(r, '/a', '/a'))).toBe('self');
      expect(errorOf(await put(r, '/a/', '/a#top'))).toBe('self');
      expect(await r.get('/a')).toBeUndefined();
    });

    it('keeps an off-site URL target as it is', async () => {
      const r = site({ siteOrigins: [ORIGIN] });
      expect((await put(r, '/a', 'https://other.example/page#part')).ok).toBe(true);
      expect(await at(r, '/a')).toBe('https://other.example/page#part 301');
    });

    it('stores a target on one of the site origins as its path', async () => {
      const r = site({ siteOrigins: [ORIGIN, 'https://www.example.com'] });
      expect((await put(r, '/a', 'https://WWW.example.com:443/New/?b=1#top')).ok).toBe(true);
      expect(await at(r, '/a')).toBe('/New?b=1 301');
    });

    it('keeps an own-origin URL as it is when siteOrigins is not set', async () => {
      const r = site();
      expect((await put(r, '/a', `${ORIGIN}/b`)).ok).toBe(true);
      expect(await at(r, '/a')).toBe(`${ORIGIN}/b 301`);
    });

    it('refuses malformed site origins when the store is created', () => {
      for (const siteOrigins of [[], ['ftp://example.com'], ['https://example.com/blog']]) {
        expect(() =>
          createContentStore({ client: documentClient(), tableName, prefix: 'x', siteOrigins })
        ).toThrow(RangeError);
      }
    });

    it('stores and finds paths longer than a key holds, apart', async () => {
      const r = site();
      const long = `/${'a'.repeat(1500)}`;
      const longer = `${long}/b`;
      expect(pathPart(long)).toHaveLength(900);
      expect(pathPart(long)).not.toBe(pathPart(longer));
      expect((await put(r, long, '/one')).ok).toBe(true);
      expect((await put(r, longer, long)).ok).toBe(true);
      // The longer path went through the long one and collapsed to its target.
      expect(await at(r, long)).toBe('/one 301');
      expect(await at(r, longer)).toBe('/one 301');
      // A permanent redirect from the target rewrites the long paths that point at it.
      expect((await put(r, '/one', '/two')).ok).toBe(true);
      expect(await at(r, long)).toBe('/two 301');
      const page = await r.list();
      expect(page.items.map((s) => s.item.from).sort()).toEqual([long, longer, '/one'].sort());
    });

    it('keeps sites apart', async () => {
      const r = site();
      const other = site();
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      expect(await other.get('/a')).toBeUndefined();
      expect((await other.list()).items).toEqual([]);
      // A chain in one site is not looked up from the other.
      expect((await put(other, '/b', '/a')).ok).toBe(true);
    });
  });

  describe('chains', () => {
    it('collapses A→B then B→C into A→C', async () => {
      const r = site();
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      const added = await put(r, '/b', '/c', 301, T1);
      expect(added.ok).toBe(true);
      expect(await at(r, '/a')).toBe('/c 301');
      expect(await at(r, '/b')).toBe('/c 301');
      const a = await r.get('/a');
      expect(a).toEqual({
        item: { from: '/a', to: '/c', status: 301, createdAt: T0, updatedAt: T1 },
        rev: 2,
      });
    });

    it('stores A→C when A→B is added after B→C', async () => {
      const r = site();
      expect((await put(r, '/b', '/c')).ok).toBe(true);
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('rewrites every redirect into the path, keeping each one’s status', async () => {
      const r = site();
      expect((await put(r, '/x', '/a', 308)).ok).toBe(true);
      expect((await put(r, '/y', '/a', 302)).ok).toBe(true);
      expect((await put(r, '/z', '/other')).ok).toBe(true);
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      expect(await at(r, '/x')).toBe('/b 308');
      expect(await at(r, '/y')).toBe('/b 302');
      expect(await at(r, '/z')).toBe('/other 301');
    });

    it('moves a rewritten redirect to its new target in the index', async () => {
      const r = site();
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      // X now points at B, so B's redirect rewrites it again.
      expect((await put(r, '/b', '/c')).ok).toBe(true);
      expect(await at(r, '/x')).toBe('/c 301');
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('rewrites a redirect that moves to an absolute URL off the index', async () => {
      const r = site();
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      expect((await put(r, '/x', 'https://other.example/')).ok).toBe(true);
      // X no longer points at A, so A's redirect leaves it alone.
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      expect(await at(r, '/x')).toBe('https://other.example/ 301');
    });

    describe('temporary redirects', () => {
      it('does not collapse through a temporary hop', async () => {
        const r = site();
        expect((await put(r, '/b', '/c', 302)).ok).toBe(true);
        expect((await put(r, '/a', '/b')).ok).toBe(true);
        expect(await at(r, '/a')).toBe('/b 301');
      });

      it('leaves redirects into a temporary one as they are', async () => {
        const r = site();
        expect((await put(r, '/x', '/a')).ok).toBe(true);
        expect((await put(r, '/a', '/b', 307)).ok).toBe(true);
        expect(await at(r, '/x')).toBe('/a 301');
        expect(await at(r, '/a')).toBe('/b 307');
      });

      it('collapses a temporary redirect through a permanent one, staying temporary', async () => {
        const r = site();
        expect((await put(r, '/b', '/c')).ok).toBe(true);
        expect((await put(r, '/a', '/b', 302)).ok).toBe(true);
        expect(await at(r, '/a')).toBe('/c 302');
      });
    });

    describe('loops', () => {
      it('refuses a redirect back to where it came from', async () => {
        const r = site();
        expect((await put(r, '/a', '/b')).ok).toBe(true);
        expect(errorOf(await put(r, '/b', '/a'))).toBe('loop');
        expect(await r.get('/b')).toBeUndefined();
        expect(await at(r, '/a')).toBe('/b 301');
      });

      it('refuses a loop through a chain of temporary redirects', async () => {
        const r = site();
        expect((await put(r, '/a', '/b', 302)).ok).toBe(true);
        expect((await put(r, '/b', '/c', 307)).ok).toBe(true);
        expect(errorOf(await put(r, '/c', '/a'))).toBe('loop');
        expect(errorOf(await put(r, '/c', '/a', 302))).toBe('loop');
        expect(await r.get('/c')).toBeUndefined();
      });

      it('refuses a loop through an absolute URL on the site', async () => {
        const r = site({ siteOrigins: [ORIGIN] });
        expect((await put(r, '/a', '/b')).ok).toBe(true);
        expect(errorOf(await put(r, '/b', `${ORIGIN}/a`))).toBe('loop');
        expect(errorOf(await put(r, '/b', 'http://EXAMPLE.com:80/a/#top'))).toBe('loop');
        expect(await r.get('/b')).toBeUndefined();
      });
    });

    it(`refuses a chain of more than ${String(MAX_REDIRECT_HOPS)} hops`, async () => {
      const r = site();
      // Temporary links, so nothing collapses: /p1 → /p2 → … → /p5.
      for (let i = 1; i < MAX_REDIRECT_HOPS; i += 1) {
        expect((await put(r, `/p${String(i)}`, `/p${String(i + 1)}`, 302)).ok).toBe(true);
      }
      // /n → /p1 … /p5 is five hops.
      expect((await put(r, '/n', '/p1')).ok).toBe(true);
      // One more link at the end makes /m → /p1 … /p6 six.
      expect((await put(r, `/p${String(MAX_REDIRECT_HOPS)}`, '/end', 302)).ok).toBe(true);
      expect(errorOf(await put(r, '/m', '/p1'))).toBe('too_long');
      expect(await r.get('/m')).toBeUndefined();
    });
  });

  describe('races', () => {
    it('fails as a conflict when a looked-up path gains a redirect first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/b', '/a'))
      );
      // A→B read B as free; B→A landing first would make a loop.
      expect(errorOf(await put(raced, '/a', '/b'))).toBe('conflict');
      expect(await r.get('/a')).toBeUndefined();
      expect(await at(r, '/b')).toBe('/a 301');
    });

    it('fails as a conflict when the redirect itself changes first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/a', '/c'))
      );
      expect(errorOf(await put(raced, '/a', '/d'))).toBe('conflict');
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('fails as a conflict when a new redirect from the path lands first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/a', '/c'))
      );
      expect(errorOf(await put(raced, '/a', '/d'))).toBe('conflict');
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('fails as a conflict when a redirect it rewrites changes first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/x', '/elsewhere'))
      );
      expect(errorOf(await put(raced, '/a', '/b'))).toBe('conflict');
      expect(await at(r, '/x')).toBe('/elsewhere 301');
      expect(await r.get('/a')).toBeUndefined();
    });

    it('skips a redirect the index still lists but that points elsewhere now', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      // /b → /d → /x → /c, with /x and /d temporary so nothing collapses.
      expect((await put(r, '/x', '/c', 302)).ok).toBe(true);
      expect((await put(r, '/d', '/x', 302)).ok).toBe(true);
      expect((await put(r, '/b', '/d')).ok).toBe(true);
      // The index still shows /x as it was before: pointing at /a.
      const stale = {
        ...redirectKey(prefix, '/x'),
        gsi1pk: `${prefix}#redirect#to#/a`,
        gsi1sk: '/x',
        kind: 'redirect',
        from: '/x',
        to: '/a',
        status: 301,
        rev: 1,
      };
      const real = documentClient();
      const client = {
        send: async (command: unknown) => {
          if (command instanceof QueryCommand && command.input.IndexName !== undefined) {
            return { Items: [stale] };
          }
          return real.send(command as PutCommand);
        },
      } as unknown as DynamoDBDocumentClient;
      // Rewriting the stale /x would make /x → /d, a loop through /d → /x.
      const added = await put(repoOn(prefix, client), '/a', '/b');
      expect(added.ok && added.value.remaining).toBe(false);
      expect(await at(r, '/a')).toBe('/d 301');
      expect(await at(r, '/x')).toBe('/c 302');
    });

    it('fails as a conflict, sending nothing, when a redirect it rewrites joins the chain', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      const real = documentClient();
      let pending = true;
      let transactions = 0;
      const client = {
        send: async (command: unknown) => {
          // Counted before sending: DynamoDB Local cancels what DynamoDB rejects outright.
          if (command instanceof TransactWriteCommand) transactions += 1;
          const out: unknown = await real.send(command as PutCommand);
          if (pending && command instanceof BatchGetCommand) {
            pending = false;
            // After /x is read as pointing at /a: /x moves on, and /b leads to it.
            expect((await put(r, '/x', '/c', 302)).ok).toBe(true);
            expect((await put(r, '/b', '/x', 302)).ok).toBe(true);
          }
          return out;
        },
      } as unknown as DynamoDBDocumentClient;
      // /a → /b looks up /b and /x, and would rewrite /x: one item twice.
      expect(errorOf(await put(repoOn(prefix, client), '/a', '/b'))).toBe('conflict');
      // Refused before sending: DynamoDB rejects a transaction naming an item twice.
      expect(transactions).toBe(0);
      expect(await r.get('/a')).toBeUndefined();
      expect(await at(r, '/x')).toBe('/c 302');
    });
  });

  describe('a path removed and given a redirect again', () => {
    it('fails as a conflict when a looked-up path is replaced in between', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/y', '/z', 302)).ok).toBe(true);
      // /y goes and comes back, now pointing at /p.
      const raced = repoOn(
        prefix,
        racing(async () => {
          expect((await r.remove('/y', 1)).ok).toBe(true);
          expect((await put(r, '/y', '/p', 302)).ok).toBe(true);
        })
      );
      // /p → /y read /y as /y → /z; writing it now would store a loop.
      expect(errorOf(await put(raced, '/p', '/y'))).toBe('conflict');
      expect(await r.get('/p')).toBeUndefined();
    });

    it('fails as a conflict when a redirect it rewrites is replaced in between', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/x', '/p')).ok).toBe(true);
      // /x goes and comes back, still pointing at /p but temporary.
      const raced = repoOn(
        prefix,
        racing(async () => {
          expect((await r.remove('/x', 1)).ok).toBe(true);
          expect((await put(r, '/x', '/p', 302)).ok).toBe(true);
        })
      );
      // Rewriting the /x it read would overwrite the new one as a 301.
      expect(errorOf(await put(raced, '/p', '/q'))).toBe('conflict');
      expect(await at(r, '/x')).toBe('/p 302');
    });

    it('puts only over the revision read when given one', async () => {
      const r = site();
      expect(errorOf(await r.put({ from: '/p', to: '/q' }, T0, { rev: 1 }))).toBe('not_found');
      const added = await r.put({ from: '/p', to: '/q' }, T0, { rev: 'new' });
      expect(added.ok && added.value.rev).toBe(1);
      expect(errorOf(await r.put({ from: '/p', to: '/z' }, T1, { rev: 'new' }))).toBe('exists');
      expect(errorOf(await r.put({ from: '/p', to: '/z' }, T1, { rev: 2 }))).toBe('conflict');
      const changed = await r.put({ from: '/p', to: '/z' }, T1, { rev: 1 });
      expect(changed.ok && changed.value.rev).toBe(2);
      expect(await at(r, '/p')).toBe('/z 301');
      expect((await r.remove('/p', 2)).ok).toBe(true);
      const again = await r.put({ from: '/p', to: '/w' }, T1, { rev: 'new' });
      expect(again.ok && again.value.rev).toBe(4);
    });

    it('fails as a conflict when the redirect it was told to expect changes first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/a', '/c'))
      );
      expect(errorOf(await raced.put({ from: '/a', to: '/d' }, T0, { rev: 1 }))).toBe('conflict');
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('fails as a conflict when a redirect lands on a path it expected to be new', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/a', '/c'))
      );
      expect(errorOf(await raced.put({ from: '/a', to: '/d' }, T0, { rev: 'new' }))).toBe(
        'conflict'
      );
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('refuses a stale rev on the redirect that replaced the one read', async () => {
      const r = site();
      expect((await put(r, '/y', '/old')).ok).toBe(true);
      expect((await r.remove('/y', 1)).ok).toBe(true);
      expect(errorOf(await r.remove('/y', 2))).toBe('not_found');
      const again = await put(r, '/y', '/new');
      expect(again.ok && again.value.rev).toBe(3);
      expect(errorOf(await r.remove('/y', 1))).toBe('conflict');
      expect(await at(r, '/y')).toBe('/new 301');
    });

    it('treats a removed path as free when looking it up', async () => {
      const r = site();
      expect((await put(r, '/y', '/z', 302)).ok).toBe(true);
      expect((await r.remove('/y', 1)).ok).toBe(true);
      // /y left a tombstone; the check that nothing redirects from it passes.
      expect((await put(r, '/p', '/y')).ok).toBe(true);
      expect(await at(r, '/p')).toBe('/y 301');
      expect((await r.list()).items.map((s) => s.item.from)).toEqual(['/p']);
    });

    it('skips a redirect the index still lists after it was removed', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      const real = documentClient();
      let before: unknown;
      const lagging = {
        send: async (command: unknown) => {
          if (command instanceof QueryCommand && command.input.IndexName !== undefined) {
            before ??= await real.send(command);
            return before;
          }
          return real.send(command as PutCommand);
        },
      } as unknown as DynamoDBDocumentClient;
      const stale = repoOn(prefix, lagging);
      // Prime the lagging index read while /x still points at /a (the put rewrites it).
      expect((await put(stale, '/a', '/b')).ok).toBe(true);
      expect((await r.remove('/x', 2)).ok).toBe(true);
      // The index answers as before; /x is a tombstone now and is left alone. The
      // tombstone filter in incomingTo is a guard: planRedirect would drop /x
      // anyway, since a tombstone has no target, so this checks the outcome only.
      expect((await put(stale, '/a', '/c')).ok).toBe(true);
      expect(await r.get('/x')).toBeUndefined();
      expect(await at(r, '/a')).toBe('/c 301');
    });
  });

  describe('transaction size', () => {
    it('rewrites as many redirects into the path as fit, leaving the rest', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      for (const from of ['/x1', '/x2', '/x3']) expect((await put(r, from, '/a')).ok).toBe(true);
      // /a, its list entry and the check that /b is free leave room for one rewrite.
      const real = documentClient();
      let before: unknown;
      const lagging = {
        send: async (command: unknown) => {
          if (command instanceof QueryCommand && command.input.IndexName !== undefined) {
            before ??= await real.send(command);
            return before;
          }
          return real.send(command as PutCommand);
        },
      } as unknown as DynamoDBDocumentClient;
      const first = await put(repoOn(prefix, lagging, 4), '/a', '/b');
      expect(first.ok && first.value.remaining).toBe(true);
      expect(await at(r, '/a')).toBe('/b 301');
      expect(await at(r, '/x1')).toBe('/b 301');
      expect(await at(r, '/x2')).toBe('/a 301');
      expect(await at(r, '/x3')).toBe('/a 301');
      // Changing /a again rewrites what is left; now there is no list entry to write.
      // The index read is replayed from before the first put, as a lagging index
      // would answer: /x1 is listed but has moved on.
      const second = await put(repoOn(prefix, lagging, 4), '/a', '/b', 308);
      expect(second.ok && second.value.remaining).toBe(false);
      expect(await at(r, '/x2')).toBe('/b 301');
      expect(await at(r, '/x3')).toBe('/b 301');
    });

    it('writes the redirect when no rewrite fits', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      for (const from of ['/x1', '/x2', '/x3']) expect((await put(r, from, '/a')).ok).toBe(true);
      expect((await put(repoOn(prefix, documentClient(), 3), '/a', '/b')).ok).toBe(true);
      expect(await at(r, '/a')).toBe('/b 301');
      expect(await at(r, '/x1')).toBe('/a 301');
    });

    it('fails with too_many when the redirect and its checks alone pass the limit', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/b', '/c', 302)).ok).toBe(true);
      // /a, its list entry, and checks on /b and /c: four.
      expect(errorOf(await put(repoOn(prefix, documentClient(), 3), '/a', '/b'))).toBe('too_many');
      expect(await r.get('/a')).toBeUndefined();
      expect((await put(repoOn(prefix, documentClient(), 4), '/a', '/b')).ok).toBe(true);
    });
  });

  describe('remove', () => {
    it('deletes the redirect at its revision, leaving redirects into it', async () => {
      const r = site();
      expect((await put(r, '/x', '/a')).ok).toBe(true);
      expect((await put(r, '/a', '/b', 302)).ok).toBe(true);
      expect(errorOf(await r.remove('/a', 2))).toBe('conflict');
      expect(await r.remove('/a/', 1)).toEqual({ ok: true, value: null });
      expect(await r.get('/a')).toBeUndefined();
      expect(await at(r, '/x')).toBe('/a 301');
      expect((await r.list()).items.map((s) => s.item.from)).toEqual(['/x']);
      // The list entry went too: the first one-item page isn't left empty.
      expect((await r.list({ limit: 1 })).items.map((s) => s.item.from)).toEqual(['/x']);
      expect(errorOf(await r.remove('/a', 1))).toBe('not_found');
      expect(errorOf(await r.remove('not a path', 1))).toBe('not_found');
    });

    it('fails as a conflict when the redirect changes first', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      const raced = repoOn(
        prefix,
        racing(() => put(r, '/a', '/c'))
      );
      expect(errorOf(await raced.remove('/a', 1))).toBe('conflict');
      expect(await at(r, '/a')).toBe('/c 301');
    });

    it('lets a removed path take a redirect again', async () => {
      const r = site();
      expect((await put(r, '/a', '/b')).ok).toBe(true);
      expect((await r.remove('/a', 1)).ok).toBe(true);
      const again = await put(r, '/a', '/c', 301, T1);
      // It carries on from the removed redirect's revisions.
      expect(again.ok && again.value).toEqual({
        item: { from: '/a', to: '/c', status: 301, createdAt: T1, updatedAt: T1 },
        rev: 3,
        remaining: false,
      });
      expect((await r.list()).items.map((s) => s.item.from)).toEqual(['/a']);
    });
  });

  describe('list', () => {
    it('pages through every redirect by the path it comes from', async () => {
      const r = site();
      const froms = ['/e', '/a', '/d', '/b?x=1', '/c', '/b'];
      for (const from of froms) expect((await put(r, from, '/target')).ok).toBe(true);
      // Changing one doesn't add a second entry.
      expect((await put(r, '/c', '/target', 302)).ok).toBe(true);
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await r.list({ limit: 2, cursor });
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map((s) => s.item.from));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== undefined);
      expect(seen).toEqual(['/a', '/b', '/b?x=1', '/c', '/d', '/e']);
      expect(pages).toBeGreaterThanOrEqual(3);
      const c = (await r.list({ limit: 100 })).items.find((s) => s.item.from === '/c');
      expect(c).toEqual({
        item: { from: '/c', to: '/target', status: 302, createdAt: T0, updatedAt: T0 },
        rev: 2,
      });
    });

    it('leaves out a redirect removed between the list read and the redirect reads', async () => {
      const prefix = nextPrefix();
      const r = repoOn(prefix, documentClient());
      expect((await put(r, '/p', '/target')).ok).toBe(true);
      expect((await put(r, '/q', '/target')).ok).toBe(true);
      const real = documentClient();
      let pending = true;
      const client = {
        send: async (command: unknown) => {
          if (pending && command instanceof BatchGetCommand) {
            pending = false;
            // /q's list entry was read; it is a tombstone by the time it is fetched.
            expect((await r.remove('/q', 1)).ok).toBe(true);
          }
          return real.send(command as PutCommand);
        },
      } as unknown as DynamoDBDocumentClient;
      const page = await repoOn(prefix, client).list();
      expect(page.items.map((s) => s.item.from)).toEqual(['/p']);
    });

    it('refuses a cursor from another list or site', async () => {
      const r = site();
      const other = site();
      for (const from of ['/a', '/b']) expect((await put(other, from, '/t')).ok).toBe(true);
      const cursor = (await other.list({ limit: 1 })).cursor;
      expect(cursor).toBeDefined();
      await expect(r.list({ cursor })).rejects.toThrow(RangeError);
      await expect(r.list({ cursor: 'not-a-cursor' })).rejects.toThrow(RangeError);
      await expect(r.list({ limit: 0 })).rejects.toThrow(RangeError);
    });
  });
});

describe('redirect keys', () => {
  it('keeps a path that fits, and cuts a longer one to a hashed key', () => {
    expect(pathPart('/a/b?c=1')).toBe('/a/b?c=1');
    const long = `/${'x'.repeat(2000)}`;
    const part = pathPart(long);
    expect(part).toHaveLength(900);
    expect(part.startsWith(long.slice(0, 835))).toBe(true);
    expect(part.charAt(835)).toBe('\u0000');
    expect(pathPart(`${long}y`)).not.toBe(part);
    expect(pathPart(`/${'x'.repeat(899)}`)).toBe(`/${'x'.repeat(899)}`);
  });

  it('keeps redirect items, target partitions and the list apart', () => {
    // A path always starts with `/`, so `/all` can't meet the list or a target partition.
    const partitions = [
      redirectKey('site', '/all').pk,
      redirectKey('site', '/to').pk,
      redirectTargetPartition('site', '/all'),
      redirectListPartition('site'),
    ];
    expect(partitions).toEqual([
      'site#redirect#/all',
      'site#redirect#/to',
      'site#redirect#to#/all',
      'site#redirect#all',
    ]);
    expect(new Set(partitions).size).toBe(partitions.length);
    expect(redirectKey('site', '/all').sk).toBe('redirect');
  });
});
