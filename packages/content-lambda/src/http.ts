/** What an authorizer attached to the request, as API Gateway passes it on. */
export interface Authorizer {
  /** A JWT authorizer: the verified token's claims. */
  jwt?: { claims: Record<string, unknown>; scopes?: readonly string[] | undefined } | undefined;
  /** A Lambda authorizer's context. */
  lambda?: Record<string, unknown> | undefined;
  iam?: Record<string, unknown> | undefined;
}

/** A request as plain data, so the API runs and tests without AWS. */
export interface AdminRequest {
  /** Upper case, such as `GET`. */
  method: string;
  /** The raw path, still percent-encoded. */
  path: string;
  /** Query parameters; the first value wins when one repeats. */
  query: Record<string, string>;
  /** The query string as it came, without the `?`, when the adapter has it. */
  rawQuery?: string | undefined;
  /** Header names in lower case. */
  headers: Record<string, string>;
  /** The body as text, if there is one. */
  body?: string | undefined;
  authorizer?: Authorizer | undefined;
}

export interface AdminResponse {
  status: number;
  headers: Record<string, string>;
  body?: string | undefined;
}

/**
 * The parts of an API Gateway HTTP API or Lambda function URL event (payload
 * format 2.0) the adapter reads. Declared here, so the package needs no
 * Lambda types.
 */
export interface HttpApiEvent {
  rawPath: string;
  rawQueryString?: string | undefined;
  headers?: Record<string, string | undefined> | undefined;
  body?: string | undefined;
  isBase64Encoded?: boolean | undefined;
  requestContext: {
    http: { method: string };
    authorizer?: Authorizer | undefined;
  };
}

/** A payload format 2.0 response. */
export interface HttpApiResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
}

/**
 * Turns a payload 2.0 event into an {@link AdminRequest}. A base64 body is
 * decoded as UTF-8; a body that isn't valid base64 or UTF-8 throws a
 * {@link BodyDecodeError}.
 */
export function toAdminRequest(event: HttpApiEvent): AdminRequest {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers[name.toLowerCase()] = value;
  }
  const query: Record<string, string> = {};
  for (const [name, value] of new URLSearchParams(event.rawQueryString ?? '')) {
    if (!(name in query)) query[name] = value;
  }
  const request: AdminRequest = {
    method: event.requestContext.http.method.toUpperCase(),
    path: event.rawPath,
    query,
    headers,
  };
  if (event.rawQueryString !== undefined) request.rawQuery = event.rawQueryString;
  if (event.body !== undefined) {
    request.body = event.isBase64Encoded === true ? decodeBase64(event.body) : event.body;
  }
  if (event.requestContext.authorizer !== undefined) {
    request.authorizer = event.requestContext.authorizer;
  }
  return request;
}

/** The event's body could not be decoded: the request is bad, not the handler. */
export class BodyDecodeError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'BodyDecodeError';
  }
}

function decodeBase64(value: string): string {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new BodyDecodeError('the body is not valid base64');
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new BodyDecodeError('the body is not valid UTF-8');
  }
}

export function toHttpResult(response: AdminResponse): HttpApiResult {
  return {
    statusCode: response.status,
    headers: response.headers,
    body: response.body ?? '',
    isBase64Encoded: false,
  };
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

/** A JSON response. Admin answers are never cached. */
export function json(
  status: number,
  value: unknown,
  headers: Record<string, string> = {}
): AdminResponse {
  return { status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(value) };
}

export function noContent(): AdminResponse {
  return { status: 204, headers: { 'cache-control': 'no-store' } };
}

/** An error the API itself raises, as `{ error, message }`. */
export function problem(
  status: number,
  error: string,
  message: string,
  headers: Record<string, string> = {}
): AdminResponse {
  return json(status, { error, message }, headers);
}

export type JsonBody =
  { ok: true; value: Record<string, unknown> } | { ok: false; response: AdminResponse };

/** Reads a JSON object body: over `maxBytes` is 413, missing or not an object is 400. */
export function readJsonObject(request: AdminRequest, maxBytes: number): JsonBody {
  const text = request.body ?? '';
  if (new TextEncoder().encode(text).length > maxBytes) {
    return {
      ok: false,
      response: problem(413, 'payload_too_large', `the body is over ${String(maxBytes)} bytes`),
    };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, response: problem(400, 'bad_request', 'the body is not valid JSON') };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, response: problem(400, 'bad_request', 'the body must be a JSON object') };
  }
  return { ok: true, value: value as Record<string, unknown> };
}
