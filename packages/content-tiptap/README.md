# @bates-solutions/content-tiptap

TipTap bindings for the Bates Solutions content libraries. Content items store their body as
TipTap's JSON document format (see `bodySchema` in content-core); this package turns that body into
HTML and plain text. The editor extensions come in a later release.

The renderer is plain TypeScript with no Node, DOM, framework or TipTap dependency, so it runs in
Lambda, edge runtimes and browsers, and server code never loads the editor. Import it from the
`/render` entry to keep it that way once the editor extensions join the main entry.

```bash
npx jsr add @bates-solutions/content-tiptap   # Node
deno add jsr:@bates-solutions/content-tiptap  # Deno
```

## Rendering a body

```ts
import { renderBody } from '@bates-solutions/content-tiptap/render';

const html = renderBody(article.body);
```

`renderBody` checks the body against content-core's `bodySchema` first and throws a `TypeError`
for one that doesn't match, including one nested deeper than `MAX_BODY_DEPTH`. It never changes the
body it is given.

Built in, named as TipTap's StarterKit and Image extension name them, with the markup TipTap itself
writes:

| Node             | HTML                                                                     |
| ---------------- | ------------------------------------------------------------------------ |
| `paragraph`      | `<p>`                                                                    |
| `heading`        | `<h2>` to `<h4>` by default (see below)                                  |
| `bulletList`     | `<ul>`                                                                   |
| `orderedList`    | `<ol>`, with `start` when it isn't 1 and `type` when it is `1 a A i I`   |
| `listItem`       | `<li>`                                                                   |
| `blockquote`     | `<blockquote>`                                                           |
| `codeBlock`      | `<pre><code>`, with `class="language-…"` for a language like `js`, `c++` |
| `horizontalRule` | `<hr>`                                                                   |
| `hardBreak`      | `<br>`                                                                   |
| `image`          | `<img>` with `src`, `alt`, `title`, `width`, `height`, `loading="lazy"`  |

| Mark        | HTML       |
| ----------- | ---------- |
| `link`      | `<a>`      |
| `bold`      | `<strong>` |
| `code`      | `<code>`   |
| `italic`    | `<em>`     |
| `strike`    | `<s>`      |
| `underline` | `<u>`      |

Marks nest in that order, outermost first, whatever order they are stored in, and a run of text
that shares a mark is wrapped once: bold text with an italic word in it is
`<strong>a <em>b</em> c</strong>`, as TipTap writes it. Tables are not built in.

### Headings

The page title is the page's `<h1>`, so the body uses `<h2>` to `<h4>`. A stored heading outside
that range is moved to the nearest level, never dropped: an `h1` renders as `<h2>`, an `h5` as
`<h4>`. Pass another range when your pages differ:

```ts
renderBody(body, { headings: { min: 1, max: 6 } }); // render levels as stored
```

### Images

`loading="lazy"` by default. Pass `imageLoading: 'eager'` for a body whose first image is above the
fold, or `'auto'` to leave the attribute out.

## Safety

The output is built from an allowlist. Nothing in a stored body can add markup the renderer
doesn't write itself:

- **Unknown types are left out.** A node of a type nothing renders is dropped whole, its content
  with it; a mark is dropped and its text kept.
- **Every text and attribute value is escaped**, and only the attributes listed above are written.
  A stored `onerror`, `style` or `class` never reaches the output.
- **Link URLs** must be http, https, mailto or tel, a root-relative path (`/about`, not the
  protocol-relative `//host`) or a fragment (`#notes`). Anything else, `javascript:` and `data:`
  included, drops the link and keeps its text. Spaces and control characters at the ends are
  trimmed, and one inside refuses the URL.
- **Image URLs** must be absolute http or https, as content-core requires for stored images.
  Anything else drops the image.
- **Links** keep `target` only when it is `_blank`, and keep `rel` tokens `nofollow`, `noopener`,
  `noreferrer`, `sponsored` and `ugc` only. Links to an http or https URL, and links that open a new
  tab, always get `rel="noopener noreferrer"`.
- **Code languages** are kept only as lower case letters, digits and `+ # -`.

`linkHref(value)` and `imageSrc(value)` apply the same URL checks and return the cleaned URL or
`undefined`, for your own templates.

## Your own blocks

Pass renderers for your own node and mark types, or to replace a built-in one. A node renderer
gets the node and a `children` function that renders its content with the same options; a mark
renderer gets the mark and its rendered content.

```ts
import { escapeHtml, htmlAttributes, renderBody } from '@bates-solutions/content-tiptap/render';

const html = renderBody(body, {
  nodes: {
    callout: (node, children) =>
      `<aside${htmlAttributes({ class: 'callout', 'data-tone': String(node.attrs?.tone ?? 'info') })}>${children()}</aside>`,
  },
  marks: {
    highlight: (_mark, content) => `<mark>${content}</mark>`,
  },
  onUnknown: ({ kind, type }) => console.warn(`Not rendered: ${kind} ${type}`),
});
```

What a renderer returns is written as is, so escape anything you take from the node with
`escapeHtml` or `htmlAttributes`. Your own marks nest inside the built-in ones. `onUnknown` is
called for each node or mark of a type nothing renders, which is a good place to log a block
the editor has and the site doesn't.

## Plain text

```ts
import { bodyText } from '@bates-solutions/content-tiptap/render';

bodyText(article.body); // 'Title\n\nFirst paragraph\n\nItem one\nItem two'
```

Blocks are separated by a blank line, list items and line breaks by a newline. Text is returned as
written, not escaped, for excerpts, reading time and search. Text in your own node types is kept;
images and other nodes without text add nothing.

## Full text in RSS

content-seo's `renderRss` takes an `html` function for each item's full text. Pass the renderer:

```ts
import { renderRss } from '@bates-solutions/content-seo';
import { renderBody } from '@bates-solutions/content-tiptap/render';

const xml = renderRss({
  site,
  feed,
  articles,
  html: (article) => renderBody(article.body, { imageLoading: 'auto' }),
});
```

Feed readers resolve relative URLs against the feed or not at all, so links in a body meant for
feeds are best stored as absolute URLs.

## License

MIT
