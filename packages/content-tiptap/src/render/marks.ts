import { htmlAttributes, isExternal, linkHref } from './html.js';
import type { BodyMark } from './types.js';

/** Wraps content in a mark. A mark it cannot write is left out, its content kept. */
type BuiltInMark = (mark: BodyMark, content: string) => string;

function element(tag: string): BuiltInMark {
  return (_mark, content) => `<${tag}>${content}</${tag}>`;
}

/** `rel` tokens kept from a stored link. Others are dropped. */
const REL_TOKENS = new Set(['nofollow', 'noopener', 'noreferrer', 'sponsored', 'ugc']);

function link(mark: BodyMark, content: string): string {
  const href = linkHref(mark.attrs?.['href']);
  if (href === undefined) return content;
  const target = mark.attrs?.['target'] === '_blank' ? '_blank' : undefined;
  const stored = mark.attrs?.['rel'];
  const rel = new Set(
    (typeof stored === 'string' ? stored.toLowerCase().split(/\s+/) : []).filter((token) =>
      REL_TOKENS.has(token)
    )
  );
  if (target !== undefined || isExternal(href)) rel.add('noopener').add('noreferrer');
  const attributes = htmlAttributes({
    href,
    target,
    rel: rel.size > 0 ? [...rel].join(' ') : undefined,
  });
  return `<a${attributes}>${content}</a>`;
}

/**
 * The built-in mark types, in the order TipTap nests them, outermost first:
 * a link holds the bold text, never the other way round.
 */
export const BUILT_IN_MARKS: ReadonlyMap<string, BuiltInMark> = new Map<string, BuiltInMark>([
  ['link', link],
  ['bold', element('strong')],
  ['code', element('code')],
  ['italic', element('em')],
  ['strike', element('s')],
  ['underline', element('u')],
]);

/** Nesting rank of each built-in mark. Your own marks nest inside them, in stored order. */
export const MARK_RANK: ReadonlyMap<string, number> = new Map(
  [...BUILT_IN_MARKS.keys()].map((type, index) => [type, index])
);
