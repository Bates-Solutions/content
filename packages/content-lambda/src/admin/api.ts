import { type Actor, EDITORIAL_ROLES, type Fields } from '@bates-solutions/content-core';
import type { ContentStore } from '@bates-solutions/content-dynamodb';
import { type Clock, systemClock } from '../clock.js';
import { type ContentItem, type Log, type PublishEvents, describeError } from '../events.js';
import {
  type AdminRequest,
  type AdminResponse,
  BodyDecodeError,
  type HttpApiEvent,
  type HttpApiResult,
  problem,
  toAdminRequest,
  toHttpResult,
} from '../http.js';
import { createRouter } from '../router.js';
import type { RequestContext } from './common.js';
import { itemRoutes } from './items.js';
import { redirectRoutes } from './redirects.js';
import { termRoutes } from './terms.js';

/** `A` and `P` are the types of articles' and pages' `fields`, from the store. */
export interface AdminApiOptions<A extends Fields = Fields, P extends Fields = Fields> {
  /** The site's store. Its `fields` schemas check `fields` in request bodies. */
  store: ContentStore<A, P>;
  /**
   * Who is asking, from a request the host has already authenticated (such as
   * the claims a JWT authorizer verified). Undefined is 401.
   */
  actor: (request: AdminRequest) => Actor | undefined | Promise<Actor | undefined>;
  /** Fired after writes that change what the public sees. */
  events?: PublishEvents<ContentItem<A, P>> | undefined;
  /**
   * An item's public URL. With it and a `urlChanged` handler, a live item
   * whose slug (or a page's parent) changes fires `urlChanged` with its old
   * URL; otherwise it fires `published`.
   */
  urlFor?: ((item: ContentItem<A, P>) => string) | undefined;
  clock?: Clock | undefined;
  /** A prefix the API is mounted under, such as `/admin`. Default none. */
  basePath?: string | undefined;
  /** Largest request body, in bytes. Default 1 MiB. */
  maxBodyBytes?: number | undefined;
  log?: Log | undefined;
}

export interface AdminApi {
  /** Answers a request given as plain data. Never throws: an unexpected error is a logged 500. */
  handle(request: AdminRequest): Promise<AdminResponse>;
  /** The same, as a Lambda handler for an HTTP API or function URL (payload format 2.0). */
  handler(event: HttpApiEvent): Promise<HttpApiResult>;
}

const DEFAULT_MAX_BODY = 1024 * 1024;

/**
 * The admin API for every collection in the store: articles and pages,
 * categories, tags, authors and redirects. The host authenticates (its
 * authorizer, its `actor` callback); the API authorises, through content-core's
 * workflow and the edit and remove rules in this package, and terms and
 * redirects are editors' to change. Every write passes the stored revision, so
 * a stale one is 409 and never overwrites.
 */
export function createAdminApi<A extends Fields = Fields, P extends Fields = Fields>(
  options: AdminApiOptions<A, P>
): AdminApi {
  const clock = options.clock ?? systemClock;
  const log = options.log ?? (() => undefined);
  const basePath = (options.basePath ?? '').replace(/\/+$/, '');
  if (basePath !== '' && !basePath.startsWith('/')) {
    throw new RangeError('content-lambda: basePath must start with /');
  }
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1) {
    throw new RangeError('content-lambda: maxBodyBytes must be a whole number from 1 up');
  }
  // The routes work on items as stored, whose `fields` the store has checked
  // against A and P: the handlers get the items they were typed for.
  const store = options.store as ContentStore;
  const events = options.events as PublishEvents | undefined;
  const urlFor = options.urlFor as ((item: ContentItem) => string) | undefined;
  const route = createRouter<RequestContext>([
    ...itemRoutes({ store, events, urlFor, maxBodyBytes, log }),
    ...termRoutes({ store, maxBodyBytes }),
    ...redirectRoutes({ store, maxBodyBytes }),
  ]);

  async function handle(request: AdminRequest): Promise<AdminResponse> {
    try {
      const actor = await options.actor(request);
      if (!isActor(actor)) return problem(401, 'unauthorized', 'sign in first');
      const path = within(request.path, basePath);
      if (path === undefined) return problem(404, 'not_found', 'no such route');
      return await route(request, path, { actor, now: clock() });
    } catch (error) {
      log(`content-lambda: ${request.method} ${request.path} failed: ${describeError(error)}`);
      return problem(500, 'internal', 'something went wrong');
    }
  }

  return {
    handle,
    async handler(event) {
      let request: AdminRequest;
      try {
        request = toAdminRequest(event);
      } catch (error) {
        if (error instanceof BodyDecodeError) {
          return toHttpResult(problem(400, 'bad_request', error.message));
        }
        // Not a payload 2.0 event, most likely: the host's wiring, not the caller's request.
        log(`content-lambda: could not read the event: ${describeError(error)}`);
        return toHttpResult(problem(500, 'internal', 'something went wrong'));
      }
      return toHttpResult(await handle(request));
    },
  };
}

/** The path below `basePath`, or undefined when it isn't under it. */
function within(path: string, basePath: string): string | undefined {
  if (basePath === '') return path;
  if (path === basePath) return '/';
  return path.startsWith(`${basePath}/`) ? path.slice(basePath.length) : undefined;
}

/** A host's callback is checked too: a malformed actor is treated as no actor. */
function isActor(value: unknown): value is Actor {
  if (typeof value !== 'object' || value === null) return false;
  const { authorId, role } = value as { authorId?: unknown; role?: unknown };
  return (
    typeof authorId === 'string' &&
    authorId !== '' &&
    typeof role === 'string' &&
    (EDITORIAL_ROLES as readonly string[]).includes(role)
  );
}
