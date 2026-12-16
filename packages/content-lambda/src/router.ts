import { type AdminRequest, type AdminResponse, problem } from './http.js';

export type Params = Record<string, string>;

export interface Route<C> {
  method: string;
  /** Segments separated by `/`; `:name` matches one segment and is passed in `params`. */
  pattern: string;
  handle: (request: AdminRequest, params: Params, context: C) => Promise<AdminResponse>;
}

/**
 * A method and path matcher. A path no route matches is 404; one that matches
 * with another method is 405 with `Allow`. Segments are percent-decoded; one
 * that can't be is 400. A trailing slash is ignored.
 */
export function createRouter<C>(
  routes: readonly Route<C>[]
): (request: AdminRequest, path: string, context: C) => Promise<AdminResponse> {
  const compiled = routes.map((route) => ({ route, parts: split(route.pattern) }));
  return async (request, path, context) => {
    let segments: string[];
    try {
      segments = split(path).map((segment) => decodeURIComponent(segment));
    } catch {
      return problem(400, 'bad_request', 'the path is not valid');
    }
    const allowed: string[] = [];
    for (const { route, parts } of compiled) {
      const params = match(parts, segments);
      if (params === undefined) continue;
      if (route.method === request.method) return route.handle(request, params, context);
      allowed.push(route.method);
    }
    if (allowed.length === 0) return problem(404, 'not_found', 'no such route');
    return problem(405, 'method_not_allowed', `use ${allowed.join(', ')}`, {
      allow: allowed.join(', '),
    });
  };
}

function split(path: string): string[] {
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  return trimmed === '' ? [] : trimmed.split('/');
}

function match(parts: readonly string[], segments: readonly string[]): Params | undefined {
  if (parts.length !== segments.length) return undefined;
  const params: Params = {};
  for (const [i, part] of parts.entries()) {
    const segment = segments[i] as string;
    if (part.startsWith(':')) {
      if (segment === '') return undefined;
      params[part.slice(1)] = segment;
    } else if (part !== segment) {
      return undefined;
    }
  }
  return params;
}
