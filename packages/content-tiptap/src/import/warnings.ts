import { MarkType, type NodeType, type Schema, type TagParseRule } from '@tiptap/pm/model';

/** Why part of the HTML didn't make it into the body as it was. */
export type ImportWarningReason =
  /** The element and everything in it were removed: a script, style, form and the like. */
  | 'removed'
  /** A link kept as text, or an image or video dropped, because its URL is refused. */
  | 'url'
  /** An iframe dropped because no embed provider takes its URL. */
  | 'embed'
  /** A video or iframe dropped because that block is switched off in the options. */
  | 'switched-off'
  /**
   * Formatting lost where the body can't carry it: any mark around or inside
   * inline code, which takes no other mark; and a link (or another mark that
   * carries data) around an image, media block or code block, or inside a
   * figure caption or code block, which hold plain text. Also a table's
   * caption, moved out as a paragraph before the table.
   */
  | 'formatting'
  /**
   * A table flattened, because tables are switched off, it sits in another
   * table's cell, or it sits in a code block or figure caption: its text is
   * kept, as paragraphs or as plain text, its rows and columns lost.
   */
  | 'table'
  /** An element with no counterpart in the body: its text is kept, its markup lost. */
  | 'unsupported';

/** One thing the import lost. The host decides whether it blocks an article's import. */
export interface ImportWarning {
  /** The element's tag name, lower case, as in `iframe`. */
  tag: string;
  reason: ImportWarningReason;
  /** The URL refused, for `url` and `embed`, or a lost link's, for `formatting`. */
  url?: string;
  /** A sentence saying what was lost, for a migration report. */
  message: string;
}

/** What the walk needs to know about the options the schema was built with. */
export interface WarningOptions {
  video: boolean;
  embeds: boolean;
}

/** Removed with everything in them, with a warning. */
const REMOVED = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'form',
  'button',
  'input',
  'select',
  'textarea',
  'object',
  'embed',
  'svg',
  'canvas',
  'audio',
  'map',
]);

/** Removed with no warning: document metadata, which carries no content. */
const METADATA = new Set(['head', 'title', 'meta', 'link', 'base']);

/**
 * Wrappers whose loss changes nothing a reader sees once the body is rendered
 * by the site: layout containers, a figure's parts read on their own, a
 * picture's alternative sources, and a table's row groups and columns (a
 * flattened table warns once, for the whole table).
 */
const SILENT = new Set([
  'html',
  'body',
  'div',
  'span',
  'section',
  'article',
  'main',
  'header',
  'footer',
  'aside',
  'nav',
  'font',
  'center',
  'figure',
  'figcaption',
  'picture',
  'source',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
  'caption',
  'colgroup',
  'col',
]);

/** `Node.ELEMENT_NODE`, spelled out: Node has no DOM globals. */
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

type Rule = { type: NodeType | MarkType; rule: TagParseRule };

/** Every rule in the schema that matches on a tag. */
function tagRules(schema: Schema): Rule[] {
  const types: (NodeType | MarkType)[] = [
    ...Object.values(schema.nodes),
    ...Object.values(schema.marks),
  ];
  return types.flatMap((type) =>
    (type.spec.parseDOM ?? []).flatMap((rule) =>
      'tag' in rule && typeof rule.tag === 'string' ? [{ type, rule }] : []
    )
  );
}

/** How the schema reads an element, as ProseMirror would. */
type Reading =
  /** As this node or mark. */
  | { type: NodeType | MarkType }
  /** Not at all: dropped with its content (an `ignore` rule). */
  | 'ignore'
  /** As its content only (a `skip` rule). */
  | 'skip'
  /** A rule for its tag looked and turned it down, as Bold does `<b style="font-weight:normal">`. */
  | 'declined'
  /** No rule for its tag. */
  | undefined;

function reading(rules: readonly Rule[], element: HTMLElement): Reading {
  let declined = false;
  for (const { type, rule } of rules) {
    if (!element.matches(rule.tag)) continue;
    if (rule.ignore === true) return 'ignore';
    if (rule.skip === true) return 'skip';
    if (rule.getAttrs?.(element) === false) {
      declined = true;
      continue;
    }
    return { type };
  }
  return declined ? 'declined' : undefined;
}

/** Whether the parser reads nothing inside an element of this type as markup. */
function opaque(type: NodeType | MarkType): type is NodeType {
  return !(type instanceof MarkType) && (type.isLeaf || type.isAtom || type.spec.code === true);
}

/** A mark that carries data, as a link carries its URL: losing one loses more than looks. */
function carriesData(type: MarkType): boolean {
  return Object.keys(type.spec.attrs ?? {}).length > 0;
}

/** The element's attribute, or undefined. */
function read(element: Element, name: string): string | undefined {
  return element.getAttribute(name) ?? undefined;
}

/** The `src` a video plays: its own, or its first `<source>` with one. */
function videoUrl(element: Element): string | undefined {
  return (
    read(element, 'src') ?? element.querySelector('source[src]')?.getAttribute('src') ?? undefined
  );
}

function warning(
  tag: string,
  reason: ImportWarningReason,
  message: string,
  url?: string
): ImportWarning {
  return url === undefined ? { tag, reason, message } : { tag, reason, url, message };
}

/**
 * The warning for an element no parse rule takes, or undefined when its loss
 * doesn't matter, and whether its content is read (true) or it is removed (false).
 */
function refused(
  element: Element,
  options: WarningOptions,
  declined: boolean
): [ImportWarning | undefined, boolean] {
  const tag = element.tagName.toLowerCase();
  switch (tag) {
    case 'a': {
      const href = read(element, 'href');
      if (href === undefined) return [undefined, true];
      return [
        warning(tag, 'url', `Link kept as text: ${href} is not a URL the renderer keeps.`, href),
        true,
      ];
    }
    case 'img': {
      const src = read(element, 'src') ?? '';
      return [
        warning(
          tag,
          'url',
          `Image dropped: ${src || 'no src'} is not an absolute http or https URL.`,
          src
        ),
        false,
      ];
    }
    case 'video': {
      if (!options.video) {
        return [
          warning(tag, 'switched-off', 'Video dropped: video blocks are switched off.'),
          false,
        ];
      }
      const src = videoUrl(element) ?? '';
      return [
        warning(tag, 'url', `Video dropped: ${src || 'no src'} is not an absolute https URL.`, src),
        false,
      ];
    }
    case 'iframe': {
      if (!options.embeds) {
        return [
          warning(tag, 'switched-off', 'Iframe dropped: embed blocks are switched off.'),
          false,
        ];
      }
      const src = read(element, 'src') ?? '';
      return [
        warning(
          tag,
          'embed',
          `Iframe dropped: no embed provider takes ${src || 'it, as it has no src'}.`,
          src
        ),
        false,
      ];
    }
    case 'table':
      return [
        warning(tag, 'table', 'Table flattened to paragraphs: tables are switched off.'),
        true,
      ];
    default:
      // A rule that turned the element down decided it isn't that mark: nothing is lost.
      if (declined || SILENT.has(tag)) return [undefined, true];
      return [
        warning(
          tag,
          'unsupported',
          `<${tag}> has no counterpart: its text is kept, its markup lost.`
        ),
        true,
      ];
  }
}

/**
 * Removes what must not be imported from `root`, and lists what the parse will
 * lose: every element no rule in the schema takes, except the wrappers whose
 * loss changes nothing, and every link or other mark the body can't carry where
 * it stands. It reads the schema's own rules, so an extension the host adds
 * counts, and an element the editor itself would read raises nothing.
 */
export function prepare(
  root: HTMLElement,
  schema: Schema,
  options: WarningOptions
): ImportWarning[] {
  const rules = tagRules(schema);
  // Each warning with its element's place in document order: a mark lost to one
  // inside it is found after that one's own warnings, so they are sorted at the end.
  const found: { order: number; warning: ImportWarning }[] = [];
  const lost = new Set<Element>();
  let order = 0;
  const lose = (mark: ActiveMark, message: string): void => {
    if (lost.has(mark.element)) return;
    lost.add(mark.element);
    const tag = mark.element.tagName.toLowerCase();
    const href = tag === 'a' ? read(mark.element, 'href') : undefined;
    found.push({ order: mark.order, warning: warning(tag, 'formatting', message, href) });
  };
  const visit = (parent: Element, marks: readonly ActiveMark[]): void => {
    for (const child of [...parent.children]) {
      if (child.nodeType !== ELEMENT_NODE) continue;
      const element = child as HTMLElement;
      const place = order++;
      const tag = element.tagName.toLowerCase();
      if (REMOVED.has(tag) || METADATA.has(tag)) {
        if (REMOVED.has(tag)) {
          found.push({
            order: place,
            warning: warning(tag, 'removed', `<${tag}> removed with everything in it.`),
          });
        }
        element.remove();
        continue;
      }
      const how = reading(rules, element);
      if (how === 'ignore') continue;
      if (how === 'skip') {
        visit(element, marks);
        continue;
      }
      if (typeof how === 'object') {
        const { type } = how;
        if (!(type instanceof MarkType) && type.spec['tableRole'] === 'table') {
          if (element.parentElement?.closest('table')) {
            found.push({
              order: place,
              warning: warning(
                tag,
                'table',
                "Table inside a table cell flattened to paragraphs: a cell can't hold a table."
              ),
            });
            visit(flattened(element), marks);
            continue;
          }
          for (const caption of [...element.children].filter((c) => tagOf(c) === 'caption')) {
            found.push({
              order: place,
              warning: warning(
                'caption',
                'formatting',
                'Table caption moved out of the table, as a paragraph before it.'
              ),
            });
            const moved = renamed(caption);
            element.before(moved);
            visit(moved, marks);
          }
          // A row with no cells, or a table with none, shows nothing: it goes.
          for (const row of [...element.querySelectorAll('tr')]) {
            if (row.querySelector('td, th') === null) row.remove();
          }
          if (element.querySelector('td, th') === null) {
            element.remove();
            continue;
          }
          // A list item starts with a paragraph: without one, the parse would
          // move the table, and what follows it, out of the list.
          const item = element.parentElement?.closest('li');
          if (item && startsItem(item, element)) {
            item.prepend(element.ownerDocument.createElement('p'));
          }
        }
        if (type instanceof MarkType) {
          const mark: ActiveMark = { type, element, order: place };
          for (const outer of marks) {
            // ProseMirror adds the inner mark to the outer ones: one that excludes
            // the other wins, the inner first. A mark nested in its own kind is kept.
            if (outer.type === type) continue;
            const [loser, winner] = type.excludes(outer.type)
              ? [outer, mark]
              : outer.type.excludes(type)
                ? [mark, outer]
                : [];
            if (loser === undefined || winner === undefined) continue;
            lose(loser, cantCombine(loser.element, winner.element));
          }
          visit(element, [...marks, mark]);
          continue;
        }
        // A media block sits outside the text, and a code block's text takes no
        // marks, so a link around either is lost.
        const media = !type.isInline && (type.isLeaf || type.isAtom);
        for (const outer of marks) {
          if (!carriesData(outer.type)) continue;
          if (media || (type.isTextblock && !type.allowsMarkType(outer.type))) {
            lose(outer, onBlock(outer.element, element));
          }
        }
        if (opaque(type)) {
          // A figure caption or code block holds plain text: what must not be
          // imported still goes, and links in it are lost.
          for (const inner of element.querySelectorAll('*')) {
            const innerTag = inner.tagName.toLowerCase();
            if (REMOVED.has(innerTag) || METADATA.has(innerTag)) {
              // One inside another already removed is gone with it.
              if (inner.isConnected && REMOVED.has(innerTag)) {
                found.push({
                  order: place,
                  warning: warning(
                    innerTag,
                    'removed',
                    `<${innerTag}> removed with everything in it.`
                  ),
                });
              }
              inner.remove();
              continue;
            }
            if (!element.contains(inner)) continue;
            // Tables on or off, one here can only keep its text.
            if (innerTag === 'table') {
              found.push({
                order: place,
                warning: warning(
                  innerTag,
                  'table',
                  `Table inside the <${tag}> flattened to its text: it holds plain text.`
                ),
              });
              flattened(inner as HTMLElement, 'span');
              continue;
            }
            const innerReading = reading(rules, inner as HTMLElement);
            if (
              typeof innerReading === 'object' &&
              innerReading.type instanceof MarkType &&
              carriesData(innerReading.type)
            ) {
              lose(
                { type: innerReading.type, element: inner, order: place },
                inText(inner, element)
              );
            }
          }
          continue;
        }
        visit(element, marks);
        continue;
      }
      const [refusal, inside] = refused(element, options, how === 'declined');
      if (refusal !== undefined) found.push({ order: place, warning: refusal });
      // A dropped image, video or iframe goes, so its fallback text isn't read as content.
      if (inside) visit(element, marks);
      else element.remove();
    }
  };
  visit(root, []);
  return found.sort((a, b) => a.order - b.order).map((entry) => entry.warning);
}

/** A mark element the walk is inside. */
interface ActiveMark {
  type: MarkType;
  element: Element;
  order: number;
}

const tagOf = (element: Element): string => element.tagName.toLowerCase();

/**
 * The element replaced by a `div` (or `span`) holding its content: the parse
 * reads a `div`'s as paragraphs and a `span`'s as text.
 */
function renamed(element: Element, tag: 'div' | 'span' = 'div'): HTMLElement {
  const replacement = element.ownerDocument.createElement(tag);
  replacement.append(...element.childNodes);
  element.replaceWith(replacement);
  return replacement;
}

/**
 * Whether `table` comes first in the list item `item`: no paragraph, text,
 * image or line break before it, at any depth. Comments, white space and
 * elements with nothing in them don't count.
 */
function startsItem(item: Element, table: Element): boolean {
  // 'table' when the walk reaches it first, 'shown' when a paragraph, text or an image does.
  const first = (node: Node): 'table' | 'shown' | undefined => {
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      if (child === table) return 'table';
      if (child.nodeType === ELEMENT_NODE) {
        // A paragraph, even an empty one, already starts the item.
        if (SHOWN.has(tagOf(child as Element))) return 'shown';
        const inner = first(child);
        if (inner !== undefined) return inner;
      } else if (child.nodeType === TEXT_NODE && SHOWS.test(child.textContent ?? '')) {
        return 'shown';
      }
    }
    return undefined;
  };
  return first(item) === 'table';
}

/** Elements that start the item's paragraph before a table, with or without text. */
const SHOWN = new Set(['p', 'img', 'br']);

/** Text the parse keeps: anything but the white space it collapses, so a no-break space counts. */
const SHOWS = /[^ \t\r\n\f]/;

/** Table parts a flattened table turns into plain `div`s, tables inside it included. */
const TABLE_PARTS = 'table, thead, tbody, tfoot, tr, td, th, caption';

/** A table turned into `div`s (or `span`s), one per row and cell, with its columns removed. */
function flattened(table: HTMLElement, tag: 'div' | 'span' = 'div'): HTMLElement {
  for (const column of [...table.querySelectorAll('colgroup, col')]) column.remove();
  const parts = [...table.querySelectorAll(TABLE_PARTS)];
  const replacement = renamed(table, tag);
  for (const part of parts) renamed(part, tag);
  return replacement;
}

function cantCombine(loser: Element, winner: Element): string {
  return `<${tagOf(loser)}> lost: it can't be combined with the <${tagOf(winner)}> it is in or around. Its text is kept.`;
}

function onBlock(mark: Element, block: Element): string {
  return `<${tagOf(mark)}> lost on the <${tagOf(block)}> inside it: that block can't carry it.`;
}

function inText(mark: Element, block: Element): string {
  return `<${tagOf(mark)}> lost inside the <${tagOf(block)}>: it holds plain text. Its text is kept.`;
}
