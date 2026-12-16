const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text or an attribute value made safe for HTML: `& < > " '` escaped. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** A value for {@link htmlAttributes}: `true` writes the bare name, `false` or `undefined` skips it. */
export type AttributeValue = string | number | boolean | undefined;

const ATTRIBUTE_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * ` name="value"` pairs for an opening tag, values escaped, in the order given.
 * Names must be lower case letters, digits and hyphens: a name is never taken
 * from content, so a bad one is a bug and throws a `RangeError`.
 */
export function htmlAttributes(attributes: Readonly<Record<string, AttributeValue>>): string {
  let out = '';
  for (const [name, value] of Object.entries(attributes)) {
    if (!ATTRIBUTE_NAME.test(name)) throw new RangeError(`Invalid attribute name: ${name}`);
    if (value === undefined || value === false) continue;
    out += value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`;
  }
  return out;
}

// The control characters are the point of these two patterns.
/* eslint-disable no-control-regex */
/** What URL parsers strip from both ends of a URL: C0 controls and space. */
const URL_EDGES = /^[\u0000- ]+|[\u0000- ]+$/g;
/** Controls URL parsers drop or choke on inside a URL, which could change how it reads. */
const URL_CONTROLS = /[\u0000-\u001f\u007f]/;
/* eslint-enable no-control-regex */

/** The URL with its ends trimmed, or undefined when it still holds a control character. */
export function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const url = value.replace(URL_EDGES, '');
  return url === '' || URL_CONTROLS.test(url) ? undefined : url;
}

/**
 * A link target safe to put in `href`, or undefined. Allowed: http, https,
 * mailto and tel URLs, root-relative paths (`/about`, not the protocol-relative
 * `//host` or `/\host`) and fragments (`#notes`). Anything else, `javascript:`
 * and `data:` included, is refused.
 */
export function linkHref(value: unknown): string | undefined {
  const url = cleanUrl(value);
  if (url === undefined) return undefined;
  if (url.startsWith('#')) return url;
  if (url.startsWith('/')) return url[1] === '/' || url[1] === '\\' ? undefined : url;
  return /^(?:https?|mailto|tel):/i.test(url) ? url : undefined;
}

/** True for an absolute http or https URL, which leaves the site. */
export function isExternal(href: string): boolean {
  return /^https?:/i.test(href);
}

/**
 * An image URL safe to put in `src`, or undefined: absolute http or https only,
 * as content-core requires for stored images. No `data:` or relative URLs.
 */
export function imageSrc(value: unknown): string | undefined {
  const url = cleanUrl(value);
  return url !== undefined && /^https?:\/\/[^\s/\\]/i.test(url) ? url : undefined;
}

/** An absolute https URL, or undefined: for video files and embeds, which must not load over http. */
export function httpsUrl(value: unknown): string | undefined {
  const url = cleanUrl(value);
  return url !== undefined && /^https:\/\/[^\s/\\]/i.test(url) ? url : undefined;
}

/** Largest width or height accepted, in pixels. */
const MAX_DIMENSION = 100_000;

/** A positive whole number of pixels, from a number or a string of digits, or undefined. */
export function dimension(value: unknown): number | undefined {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{1,6}$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isInteger(n) && n > 0 && n <= MAX_DIMENSION ? n : undefined;
}
