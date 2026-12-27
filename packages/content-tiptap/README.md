# @bates-solutions/content-tiptap

TipTap bindings for the Bates Solutions content libraries. Content items store their body as
TipTap's JSON document format (see `bodySchema` in content-core). This package gives you the TipTap
extensions to edit that body, and a renderer that turns it into HTML and plain text. The two agree:
the editor offers only what the renderer writes, and refuses links and images the renderer would
drop.

It comes in three entries:

- `@bates-solutions/content-tiptap/render`: the renderer, `parseBody` and the URL helpers. Plain
  TypeScript with no Node, DOM, framework or TipTap dependency, so it runs in Lambda, edge runtimes
  and browsers. Server code imports this entry and never loads the editor.
- `@bates-solutions/content-tiptap`: everything above, plus the editor extensions. Needs TipTap
  3.32.3 or later.
- `@bates-solutions/content-tiptap/import`: `htmlToBody`, which turns HTML from another system into
  a body, for a migration. Needs TipTap too, and an HTML parser you pass in (see
  [Importing HTML](#importing-html)).

```bash
npx jsr add @bates-solutions/content-tiptap   # Node
deno add jsr:@bates-solutions/content-tiptap  # Deno

# For the editor, TipTap 3.32.3 or later:
npm install @tiptap/core @tiptap/pm @tiptap/starter-kit @tiptap/extension-heading \
  @tiptap/extension-image @tiptap/extension-link @tiptap/extension-code-block @tiptap/extensions \
  @tiptap/extension-table
```

Upgrading from 0.2: the editor and `htmlToBody` now need `@tiptap/extension-table` too, at the same
version as your other TipTap packages, even with tables turned off. The editor offers tables by
default; pass `tables: false` to keep them out (see [Tables](#tables)).

JSR has no peer dependencies, so the package lists these TipTap packages as ordinary dependencies
with the range `^3.32.3`. Keep your own TipTap on 3.32.3 or later and the package manager installs
one copy that both share. On an older 3.x it installs a second copy for this package, and two
copies of TipTap and ProseMirror in one editor break it. Versions before 3.32.3 also link a pasted
bare domain as `http://` rather than `https://`.

## The editor

`contentExtensions()` returns the TipTap extensions for a content body. They are framework-neutral:
pass them to `new Editor()`, `useEditor()` from `@tiptap/react`, or your Angular wrapper.

```ts
import { Editor } from '@tiptap/core';
import {
  EMPTY_BODY,
  contentExtensions,
  editorContent,
  parseBody,
} from '@bates-solutions/content-tiptap';

const editor = new Editor({
  element: document.querySelector('#body')!,
  extensions: contentExtensions({ placeholder: 'Write something…' }),
  content: editorContent(article?.body ?? EMPTY_BODY),
});

// On save: check the body before it leaves the page.
const body = parseBody(editor.getJSON());
```

What they include:

- StarterKit: paragraphs, headings, bullet and ordered lists, blockquotes, code blocks, horizontal
  rules, line breaks, bold, italic, strike, underline, code and links, with undo and the usual
  editing helpers.
- Images, by absolute http or https URL. Uploading is your app's job: upload the file, then call
  `editor.commands.setImage({ src, alt })` with its URL.
- Media blocks: `figure` (an image with a caption), `video` (a self-hosted video file) and `embed`
  (a YouTube or Vimeo player). See [Media blocks](#media-blocks).
- Tables, with blocks in the cells and merged cells. See [Tables](#tables).
- No task lists or other types the renderer doesn't write.

How they behave:

- **Headings** are h2 to h4 by default, as in `renderBody`. A pasted `<h1>` becomes an h2 and an
  `<h5>` an h4, rather than a paragraph. Pass the same `headings` range to both if your pages
  differ: `contentExtensions({ headings: { min: 1, max: 6 } })`.
- **Links** follow the renderer's URL rule. `setLink` with a `javascript:`, `data:`,
  protocol-relative or relative URL does nothing, and pasted links like that keep their text only.
  Typed and pasted URLs become links: `example.com` as `https://example.com`, an email address
  as a `mailto:` link. A pasted link keeps only its `href`, `target` and `rel`. Links don't open on click
  while editing. A new link stores no `target` or `rel`, so it opens in the same tab; the renderer
  adds `rel="noopener noreferrer"` to external links.
- **Code blocks** pasted with a language class keep it in lower case, as the renderer writes it.
- **Images** pasted with a relative or `data:` URL are left out, and `setImage` with one does
  nothing.
- **Media blocks** are held to the renderer's rules however they get in. Pasted HTML is read into
  the stored form, the insert commands refuse what the renderer would drop, and after any other
  change (`updateAttributes`, raw JSON through `insertContent`) a block is corrected in the same
  undo step. A stored block the renderer would drop is kept and shows as an empty
  `<div data-dropped>`, so an embed from a provider the editor doesn't know survives edits. It is
  kept in `getJSON` only: the placeholder carries no data, so `getHTML`, or cutting and pasting
  the block, drops it. Save the JSON.

Options:

| Option        | Default  | What it does                                                                 |
| ------------- | -------- | ---------------------------------------------------------------------------- |
| `headings`    | h2 to h4 | Heading levels offered; pasted headings move into the range                  |
| `placeholder` | none     | Text shown in an empty editor                                                |
| `figure`      | `true`   | `false` turns the figure block off (see below)                               |
| `video`       | `true`   | `false` turns the video block off (see below)                                |
| `embeds`      | none     | Embed providers besides YouTube and Vimeo; `false` turns the embed block off |
| `tables`      | `true`   | `false` turns tables off (see below)                                         |
| `extra`       | none     | Your own extensions, added after the built-in ones                           |

A block turned off can't be pasted or inserted, and its insert commands are gone. It stays in the
schema, so a stored body that holds one still opens and keeps it in `getJSON`: TipTap would
otherwise throw the whole document away. It shows as usual, except that with `embeds: false` an
embed from one of your own providers shows as the empty placeholder. Cutting and pasting it doesn't
bring it back: a figure comes back as an image and a paragraph, a video or embed not at all.

An extension in `extra` that adds a node or mark needs a renderer in `renderBody`'s `nodes` or
`marks` too (see [Your own blocks](#your-own-blocks)), or the renderer leaves it out.

`editorContent(body)` hands a stored body to TipTap. It caps table cell spans as the renderer does
(see [Tables](#tables)) and otherwise returns the same object: TipTap's
`JSONContent` type is only stricter about optional properties than content-core's `Body`.

## Checking a body

`parseBody(value)` checks any value against content-core's `bodySchema` and returns it typed as a
`Body`, or throws a `TypeError` that names where it fails, including a body nested deeper than
`MAX_BODY_DEPTH`. Run the editor's output through it before saving, and run every body that
reaches your API through it too. It is in the `/render` entry, so a Lambda can use it without
TipTap.

`EMPTY_BODY` is the body of a new item: one empty paragraph, as TipTap starts. It is frozen, so
copy it before changing it.

## Rendering a body

```ts
import { renderBody } from '@bates-solutions/content-tiptap/render';

const html = renderBody(article.body);
```

`renderBody` checks the body with `parseBody` first and throws a `TypeError`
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
| `figure`         | `<figure><img><figcaption>` (see [Media blocks](#media-blocks))          |
| `video`          | `<video controls>`                                                       |
| `embed`          | `<iframe>` from an allowed provider                                      |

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

## Media blocks

Three block types beyond StarterKit. The editor and the renderer share one validator for each, so
the editor stores only what the renderer writes.

Their insert commands are `setFigure`, `setVideo`, `setEmbed` and `setEmbedFromUrl`. A JSR package
can't add commands to TipTap's types itself, so add them once in your app for TypeScript to know
them:

```ts
import type { MediaCommands } from '@bates-solutions/content-tiptap';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    contentMedia: MediaCommands<ReturnType>;
  }
}
```

### Figure

An image with an optional plain-text caption.

```ts
editor.commands.setFigure({ src: url, alt: 'Jars on a shelf', caption: 'The first batch' });
```

| Attribute | Stored as                                                                  |
| --------- | -------------------------------------------------------------------------- |
| `src`     | Absolute http or https URL. Anything else drops the block                  |
| `alt`     | Text; an empty string marks a decorative image                             |
| `width`   | Whole pixels, or null                                                      |
| `height`  | Whole pixels, or null                                                      |
| `caption` | Plain text, or null. Whitespace is collapsed; blank text is stored as null |

It renders as `<figure><img …><figcaption>…</figcaption></figure>`, the caption only when there is
one. The image takes `imageLoading` like any other.

### Video

A self-hosted video file, played with the browser's own controls.

```ts
editor.commands.setVideo({ src: 'https://cdn.example.com/tour.mp4', poster: posterUrl });
```

| Attribute     | Stored as                                                   |
| ------------- | ----------------------------------------------------------- |
| `src`         | Absolute **https** URL. Anything else drops the block       |
| `poster`      | Absolute https URL, or null                                 |
| `width`       | Whole pixels, or null                                       |
| `height`      | Whole pixels, or null                                       |
| `muted`       | `true` or `false`                                           |
| `loop`        | `true` or `false`                                           |
| `playsinline` | `true` or `false`: plays in place on phones                 |
| `autoplay`    | `true` only when `muted` is too: never autoplays with sound |

`controls` is always on. A video that should play on its own, like a short loop, needs `muted`,
`autoplay` and `playsinline`.

In the editor a muted video is silent too: the editor sets the element's `muted` property, which
the `muted` attribute alone doesn't do for an element built in script.

### Embed

A video player in an iframe, from an allowed provider only. The block stores the provider's name
and the video's id, never a URL: the renderer builds the iframe URL from them, so nothing in a
stored body can point an iframe anywhere else.

```ts
import { embedFromUrl } from '@bates-solutions/content-tiptap';

embedFromUrl('https://youtu.be/dQw4w9WgXcQ'); // { provider: 'youtube', id: 'dQw4w9WgXcQ' }
editor.commands.setEmbedFromUrl(pastedUrl, { title: 'Our first market' });
editor.commands.setEmbed({ provider: 'vimeo', id: '76979871' });
```

Built-in providers:

| Provider  | Takes                                                                      | Plays from                                    |
| --------- | -------------------------------------------------------------------------- | --------------------------------------------- |
| `youtube` | `youtube.com/watch?v=`, `youtu.be/`, `/shorts/`, `/live/`, `/embed/` links | `https://www.youtube-nocookie.com/embed/<id>` |
| `vimeo`   | `vimeo.com/<id>`, channel and group links, `player.vimeo.com/video/<id>`   | `https://player.vimeo.com/video/<id>`         |

YouTube plays from youtube-nocookie.com, which sets no cookies until the video plays. Only single
videos are taken: YouTube playlist and live-channel links, and unlisted Vimeo links (a hash after
the id, or `h=`), are refused rather than stored as a player that can't play, so `setEmbedFromUrl`
returns false for them. Lookalike hosts (`youtube.com.evil.test`) and anything that isn't a link
to a video are refused too.

Pasting a video link into the editor inserts an embed when the whole paste is that one link, a
provider takes it (yours included), and nothing is selected. Anything else pastes as before: a
link with other text, or pasted over selected text or a selected block, becomes a link; a paste
that also holds an image or another media block keeps all of it and makes no embed; a link a
provider refuses stays a link; and in a code block it stays text. With `embeds: false`, pasting
never makes an embed.

| Attribute  | Stored as                                                            |
| ---------- | -------------------------------------------------------------------- |
| `provider` | A provider's name. An unknown one drops the block                    |
| `id`       | Letters, digits, `_` and `-`, up to 64, and one the provider accepts |
| `title`    | Text read out by screen readers, or null for the provider's title    |
| `width`    | Whole pixels, or null                                                |
| `height`   | Whole pixels, or null                                                |

It renders as an `<iframe>` with `loading="lazy"`,
`referrerpolicy="strict-origin-when-cross-origin"`, a fixed `allow` list (no camera, microphone
or location), `allowfullscreen`, and always a `title`. No `style` is written, so pages under a
strict `style-src` policy need no exception; size players in your stylesheet, for example
`iframe { width: 100%; height: auto; aspect-ratio: 16 / 9; }`. Your Content-Security-Policy needs
`frame-src https://www.youtube-nocookie.com https://player.vimeo.com`.

#### Your own providers

Pass a provider to both the editor and the renderer:

```ts
import type { EmbedProvider } from '@bates-solutions/content-tiptap/render';

const clips: EmbedProvider = {
  name: 'clips',
  title: 'Clip',
  match: (url) => /^https:\/\/clips\.example\.com\/(?:embed\/)?(\w+)$/.exec(url)?.[1],
  src: (id) => `https://clips.example.com/embed/${id}`,
};

contentExtensions({ embeds: [clips] });
renderBody(body, { embeds: [clips] });
```

`match` returns the id in a pasted URL, or undefined, and must also accept the URLs `src` builds,
so pasted HTML reads back. `src` returns an absolute https URL, or undefined to refuse an id; the
renderer drops the block for anything else. Names are lower case letters, digits and hyphens. A
provider with a built-in's name replaces it.

## Tables

A table is four node types, as TipTap names them: `table` holds `tableRow`s, and a row holds
`tableHeader` and `tableCell` cells. A cell holds blocks, not text: paragraphs, lists, images and
the rest.

```html
<table>
  <tbody>
    <tr>
      <th colspan="2"><p>Opening hours</p></th>
    </tr>
    <tr>
      <td><p>Monday</p></td>
      <td><p>9 to 5</p></td>
    </tr>
  </tbody>
</table>
```

The renderer writes what TipTap writes, less the `<colgroup>` and the width style: style the table
with your page's CSS. A cell's `colspan` and `rowspan` are written when they are a whole number
above 1, and capped at 100. Its stored column width (`colwidth`, from a pasted table's
`<colgroup>`) is kept in the body but not written. Cell alignment is not kept: the editor reads no
`text-align` or `align` from a paste and shows none, as the renderer writes no inline styles.

In the editor, use TipTap's table commands from your toolbar: `insertTable({ rows, cols,
withHeaderRow })`, `addRowAfter`, `addColumnAfter`, `deleteRow`, `mergeCells`, `splitCell`,
`toggleHeaderRow`, `deleteTable` and the rest. Column resizing is off. `tables: false` turns tables
off the way `figure: false` turns figures off: a pasted table comes in as its text, and a stored one
still opens and renders.

`htmlToBody` keeps tables too: see [Importing HTML](#importing-html).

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
- **Table cells** keep only `colspan` and `rowspan`, as whole numbers up to 100.
- **Video URLs** must be absolute https, and a video never autoplays with sound.
- **Iframes** are written only for an embed from an allowed provider, with a URL the provider
  builds from a checked id. A stored URL is never used.

`linkHref(value)` and `imageSrc(value)` apply the same URL checks and return the cleaned URL or
`undefined`, for your own templates. `embedFromUrl(url, providers?)` finds an embeddable video in a
URL the same way the editor does.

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
images, media blocks and other nodes without text add nothing.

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

## Importing HTML

Moving a blog from another system means turning its HTML into bodies. `htmlToBody`, in the
`@bates-solutions/content-tiptap/import` entry, reads HTML with the same rules the editor applies to
a paste, and returns a body `parseBody` has checked, ready to store, plus a list of what it lost:

```ts
import { htmlToBody } from '@bates-solutions/content-tiptap/import';
import { Window } from 'happy-dom';

// happy-dom 21 runs no scripts and loads no stylesheets, images or frames by default;
// this stops it fetching script files too.
const window = new Window({ settings: { disableJavaScriptFileLoading: true } });
const parser = new window.DOMParser();

for (const post of oldPosts) {
  try {
    const { body, warnings } = htmlToBody(post.html, { parser });
    for (const warning of warnings) console.warn(post.slug, warning.message);
    // Store the body with your other fields, or hold the post back for a look.
  } catch (error) {
    // A TypeError: HTML no body can hold, such as lists nested past content-core's limit.
    console.error(post.slug, error);
  }
}

await window.happyDOM.close();
```

You pass the HTML parser, so the package adds no dependency to your site. In a Node migration
script, install a server-side DOM such as `happy-dom` (`npm install --save-dev happy-dom`) and pass
its `DOMParser`, set up as above so the old HTML can't run or fetch anything; close its window when
you're done. In a browser, pass `new DOMParser()`, whose documents never run or load anything.

Pass the same `headings`, `figure`, `video`, `embeds`, `tables` and `extra` options as your editor and
renderer, so the import accepts the same blocks. A whole document (`<!DOCTYPE html>` or `<html>`)
is read from its `<body>`; anything else is read as a fragment.

What it keeps: paragraphs, headings (moved into the heading range), lists, quotes, code blocks,
rules, line breaks, bold, italic, strike, underline, inline code, links the renderer keeps, images
with absolute http or https URLs, figures with one image and a caption, videos with an absolute
https URL (from `src` or the first https `<source>`), iframes an embed provider takes, as embed
blocks, and tables. Inline styles, classes, ids and layout wrappers (`div`, `span`, `section` and the
like) are dropped with no warning.

Tables keep their rows and cells. The rows of `<thead>`, `<tbody>` and `<tfoot>` become one run of
rows in document order, `<th>` cells stay header cells, and inline text in a cell is wrapped in a
paragraph. `colspan` and `rowspan` are kept, capped at 100; widths, alignment and styles are dropped
with no warning, as are rows and tables with no cells. A `<caption>` moves out of the table as a
paragraph before it, and a table inside a cell is flattened to paragraphs; each warns. A table that is
the first thing in a list item is moved out after the list, as a list item starts with a paragraph:
the editor does the same with a paste. With `tables: false`, every table is flattened to paragraphs,
with a warning.

Each warning has the element's `tag`, a `reason`, the refused `url` where there is one, and a
`message` for a migration report. You decide whether a warning stops a post's import.

| `reason`       | What happened                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `removed`      | A `script`, `style`, `noscript`, `template`, `form` (and its controls), `object`, `embed`, `svg`, `canvas`, `audio` or `map`, removed with its content                                                                                                                                                                                                                              |
| `url`          | A link kept as text, or an image or video dropped, because the renderer refuses its URL                                                                                                                                                                                                                                                                                             |
| `embed`        | An iframe dropped because no embed provider takes its URL                                                                                                                                                                                                                                                                                                                           |
| `switched-off` | A video or iframe dropped because `video` or `embeds` is `false`                                                                                                                                                                                                                                                                                                                    |
| `formatting`   | Formatting lost where the body can't carry it: any mark around or inside inline code (`<a><code>fn()</code></a>`), and a link around an image, media block or code block, or inside a figure caption or code block. Bold or italics there are dropped without a warning. Also a table `<caption>`, moved out before its table. Also a table `<caption>`, moved out before its table |
| `table`        | A table flattened to paragraphs, because it sits in another table's cell or `tables` is `false`: its text is kept, its rows and columns lost                                                                                                                                                                                                                                        |
| `unsupported`  | Another element with no counterpart, such as `sup` or `dl`: its text is kept, its markup lost                                                                                                                                                                                                                                                                                       |

HTML `renderBody` wrote for a body the editor made reads back with no warnings, and renders the same.

## License

MIT
