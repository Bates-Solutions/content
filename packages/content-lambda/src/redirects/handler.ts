import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { type Log, describeError } from '../events.js';
import {
  type AdminRequest,
  type AdminResponse,
  BodyDecodeError,
  type HttpApiEvent,
  type HttpApiResult,
  toAdminRequest,
  toHttpResult,
} from '../http.js';
import { type ContentRoutes, type RedirectAnswer, lookupRedirect } from './lookup.js';

export interface RedirectHandlerOptions {
  /** The site's store. */
  store: ContentStore;
  /** The host's article and page URLs; without them only stored redirects are answered. */
  routes?: ContentRoutes | undefined;
  /** Seconds a permanent redirect (301, 308) may be cached. Default 300. */
  cacheSeconds?: number | undefined;
  /** Seconds a temporary redirect (302, 307) or a 404 may be cached. Default 60. */
  shortCacheSeconds?: number | undefined;
  /**
   * Read the path to look up from this query parameter, for a server calling
   * the handler over HTTP. Default: the request's own path and query, for a
   * CloudFront origin.
   */
  pathParam?: string | undefined;
  /**
   * The answer when nothing redirects, such as the site's 404 page. It gets
   * the short cache time unless it sets `cache-control` itself. Default: a
   * plain-text 404.
   */
  notFound?: ((request: AdminRequest) => AdminResponse | Promise<AdminResponse>) | undefined;
  /** Read strongly consistent. Default false; see {@link lookupRedirect}. */
  consistent?: boolean | undefined;
  log?: Log | undefined;
}

/** Plain function properties, so `export const handler = redirects.handler` works. */
export interface RedirectHandler {
  /** Where a path redirects, as {@link lookupRedirect} answers with these options. */
  lookup: (path: string) => Promise<RedirectAnswer | undefined>;
  /** Answers a request given as plain data. Never throws: an unexpected error is a logged 500. */
  handle: (request: AdminRequest) => Promise<AdminResponse>;
  /** The same, as a Lambda handler for a function URL or HTTP API (payload format 2.0). */
  handler: (event: HttpApiEvent) => Promise<HttpApiResult>;
}

const NO_STORE = { 'cache-control': 'no-store' };

/**
 * Answers old URLs: stored redirects, and articles and pages that moved away
 * from a slug, through {@link lookupRedirect}. Run it as a CloudFront origin
 * (a Lambda function URL) for paths the site doesn't serve, or call `lookup`
 * from a server-side renderer. GET and HEAD only.
 */
export function createRedirectHandler(options: RedirectHandlerOptions): RedirectHandler {
  const cacheSeconds = seconds(options.cacheSeconds, 300, 'cacheSeconds');
  const shortCacheSeconds = seconds(options.shortCacheSeconds, 60, 'shortCacheSeconds');
  const log = options.log ?? (() => undefined);
  const { store, routes, pathParam, notFound } = options;
  const consistent = options.consistent === true;

  const lookup = (path: string) => lookupRedirect(store, path, { routes, consistent });

  async function handle(request: AdminRequest): Promise<AdminResponse> {
    const head = request.method === 'HEAD';
    if (request.method !== 'GET' && !head) {
      return text(405, 'Method not allowed', { ...NO_STORE, allow: 'GET, HEAD' }, false);
    }
    let path: string;
    if (pathParam === undefined) {
      path = request.path + queryOf(request);
    } else {
      const value = request.query[pathParam];
      if (value === undefined || value === '') {
        return text(400, `Missing the ${pathParam} parameter`, NO_STORE, head);
      }
      path = value;
    }
    try {
      const answer = await lookup(path);
      if (answer !== undefined) {
        const temporary = answer.status === 302 || answer.status === 307;
        return {
          status: answer.status,
          headers: {
            location: answer.location,
            'cache-control': cache(temporary ? shortCacheSeconds : cacheSeconds),
          },
        };
      }
      if (notFound === undefined) {
        return text(404, 'Not found', { 'cache-control': cache(shortCacheSeconds) }, head);
      }
      const response = await notFound(request);
      const headers = { ...response.headers };
      if (!Object.keys(headers).some((name) => name.toLowerCase() === 'cache-control')) {
        headers['cache-control'] = cache(shortCacheSeconds);
      }
      return head ? { status: response.status, headers } : { ...response, headers };
    } catch (error) {
      log(`content-lambda: redirect lookup for ${path} failed: ${describeError(error)}`);
      return text(500, 'Something went wrong', NO_STORE, head);
    }
  }

  return {
    lookup,
    handle,
    handler: async (event) => {
      let request: AdminRequest;
      try {
        request = toAdminRequest(event);
      } catch (error) {
        if (error instanceof BodyDecodeError) {
          return toHttpResult(text(400, error.message, NO_STORE, false));
        }
        log(`content-lambda: could not read the event: ${describeError(error)}`);
        return toHttpResult(text(500, 'Something went wrong', NO_STORE, false));
      }
      return toHttpResult(await handle(request));
    },
  };
}

/** The request's query as a `?` suffix: the raw one when the adapter kept it. */
function queryOf(request: AdminRequest): string {
  if (request.rawQuery !== undefined) return request.rawQuery === '' ? '' : `?${request.rawQuery}`;
  const query = new URLSearchParams(request.query).toString();
  return query === '' ? '' : `?${query}`;
}

function cache(maxAge: number): string {
  return `public, max-age=${String(maxAge)}`;
}

function text(
  status: number,
  message: string,
  headers: Record<string, string>,
  head: boolean
): AdminResponse {
  const all = { 'content-type': 'text/plain; charset=utf-8', ...headers };
  return head ? { status, headers: all } : { status, headers: all, body: message };
}

function seconds(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`content-lambda: ${name} must be a whole number of seconds from 0 up`);
  }
  return value;
}
