import type { MarkType, NodeType, Schema, TagParseRule } from '@tiptap/pm/model';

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
   * Formatting lost to a mark it can't be combined with: inline code takes no
   * other mark, so a link or bold around or inside `<code>` is lost.
   */
  | 'formatting'
  /** A table, flattened: its text is kept as paragraphs, its rows and columns lost. */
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
 * picture's alternative sources, and a table's parts (the table itself warns).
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

/** The type of the first rule that takes the element, as ProseMirror would read it, or undefined. */
function accepting(rules: readonly Rule[], element: HTMLElement): NodeType | MarkType | undefined {
  for (const { type, rule } of rules) {
    if (!element.matches(rule.tag)) continue;
    if (rule.ignore === true || rule.skip === true) return undefined;
    if (rule.getAttrs?.(element) === false) continue;
    return type;
  }
  return undefined;
}

/** Whether the parser reads nothing inside an element of this type as markup. */
function opaque(type: NodeType | MarkType): boolean {
  return 'isLeaf' in type && (type.isLeaf || type.isAtom || type.spec.code === true);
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
function refused(element: Element, options: WarningOptions): [ImportWarning | undefined, boolean] {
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
        warning(tag, 'table', "Table flattened to paragraphs: tables aren't supported."),
        true,
      ];
    default:
      if (SILENT.has(tag)) return [undefined, true];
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
 * loss changes nothing, and every mark lost to one it can't be combined with.
 * It reads the schema's own rules, so an extension the host adds counts, and an
 * element the editor itself would read raises nothing.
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
      const type = accepting(rules, element);
      if (type !== undefined) {
        if (opaque(type)) continue;
        if (!('isLeaf' in type)) {
          const mark: ActiveMark = { type, element, order: place };
          for (const outer of marks) {
            // ProseMirror keeps the mark that excludes the other, whichever is outside.
            const loser = outer.type.excludes(type)
              ? mark
              : type.excludes(outer.type)
                ? outer
                : undefined;
            if (loser === undefined || lost.has(loser.element)) continue;
            lost.add(loser.element);
            const winner = loser === mark ? outer : mark;
            found.push({ order: loser.order, warning: excluded(loser.element, winner.element) });
          }
          visit(element, [...marks, mark]);
        } else {
          visit(element, marks);
        }
        continue;
      }
      const [refusal, inside] = refused(element, options);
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

/** The warning for formatting lost to a mark it can't be combined with, such as inline code. */
function excluded(loser: Element, winner: Element): ImportWarning {
  const tag = loser.tagName.toLowerCase();
  const other = winner.tagName.toLowerCase();
  const href = tag === 'a' ? read(loser, 'href') : undefined;
  return warning(
    tag,
    'formatting',
    `<${tag}> lost: it can't be combined with the <${other}> it is in or around. Its text is kept.`,
    href
  );
}
