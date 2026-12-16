import { Node } from '@tiptap/core';
import type { DOMOutputSpec, Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { BlockElement } from '../render/blocks/element.js';

/** A block element as a ProseMirror DOM spec: the same markup the renderer writes. */
export function toDom(element: BlockElement): DOMOutputSpec {
  const attrs: Record<string, string> = {};
  for (const [name, value] of Object.entries(element.attributes)) {
    if (value === undefined || value === false) continue;
    attrs[name] = value === true ? '' : String(value);
  }
  const children = (element.children ?? []).map((child) =>
    typeof child === 'string' ? child : toDom(child)
  );
  return [element.tag, attrs, ...children] as DOMOutputSpec;
}

/** True when every attribute in `attrs` already has that value on the node. */
function stored(node: ProseMirrorNode, attrs: object): boolean {
  return Object.entries(attrs).every(([name, value]) => node.attrs[name] === value);
}

/**
 * Keeps every block of one type in the form the renderer writes. After any
 * change to the document, in the same undo step, a block whose attributes are
 * not in stored form is corrected, and one the renderer would drop is removed.
 * This catches what parse rules and commands can't: `updateAttributes`,
 * `insertContent` with raw JSON, and other extensions' paste handlers.
 */
function normaliser(name: string, clean: (attrs: unknown) => object | undefined): Plugin {
  return new Plugin({
    appendTransaction(transactions, _old, state) {
      if (!transactions.some((transaction) => transaction.docChanged)) return null;
      const changes: { pos: number; node: ProseMirrorNode; attrs: object | undefined }[] = [];
      state.doc.descendants((node, pos) => {
        if (node.type.name !== name) return true;
        const attrs = clean(node.attrs);
        if (attrs === undefined || !stored(node, attrs)) changes.push({ pos, node, attrs });
        return false;
      });
      if (changes.length === 0) return null;
      const tr = state.tr;
      // Last first, so a removal doesn't move the positions still to change.
      for (const { pos, node, attrs } of changes.reverse()) {
        if (attrs === undefined) tr.delete(pos, pos + node.nodeSize);
        else tr.setNodeMarkup(pos, undefined, attrs);
      }
      return tr;
    },
  });
}

export interface BlockNodeConfig<A extends object> {
  name: string;
  /** The parse rule's selector for pasted HTML. */
  tag: string;
  /** The stored attributes and their defaults, as TipTap declares them. */
  defaults: Readonly<Record<string, unknown>>;
  /** Raw attribute values from a pasted element. */
  read: (element: HTMLElement) => Record<string, unknown>;
  /** The shared validator: stored form, or undefined when the renderer drops the block. */
  clean: (value: unknown) => A | undefined;
  /** The shared markup. */
  render: (attrs: A) => BlockElement;
}

/**
 * A leaf block node held to the renderer's rules everywhere it can enter the
 * document: pasted HTML goes through `clean`, it shows with the renderer's
 * markup, and the normaliser corrects any other change. A stored block the
 * renderer drops shows as an empty `<div data-dropped="name">`.
 */
export function blockNode<A extends object>(config: BlockNodeConfig<A>): Node {
  const { name, clean } = config;
  return Node.create({
    name,
    group: 'block',
    atom: true,
    draggable: true,
    addAttributes() {
      return Object.fromEntries(
        Object.entries(config.defaults).map(([key, value]) => [
          key,
          // The parse rule reads every attribute; TipTap's own reading would override it.
          { default: value, parseHTML: () => null, rendered: false },
        ])
      );
    },
    parseHTML() {
      return [
        {
          tag: config.tag,
          getAttrs: (element: HTMLElement) =>
            (clean(config.read(element)) as Record<string, unknown> | undefined) ?? false,
        },
      ];
    },
    renderHTML({ node }) {
      const attrs = clean(node.attrs);
      return attrs === undefined ? ['div', { 'data-dropped': name }] : toDom(config.render(attrs));
    },
    addProseMirrorPlugins() {
      return [normaliser(name, clean)];
    },
  });
}
