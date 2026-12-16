import { cleanUrl, dimension, httpsUrl } from '../html.js';
import { attributeRecord, plainText, type BlockElement } from './element.js';

/**
 * A site whose players an `embed` block may show. The stored block holds only
 * the provider's name and the video's id; the iframe URL is always built by
 * `src`, never stored.
 */
export interface EmbedProvider {
  /** Stored in the block: lower case letters, digits and hyphens, starting with a letter. */
  name: string;
  /** The iframe's `title` when the block has none. Default the name. */
  title?: string | undefined;
  /**
   * The video id in a URL someone pasted, or undefined when the URL isn't this
   * provider's. It must also accept every URL `src` builds, so pasted HTML with
   * the iframe in it reads back. Ids are kept only as letters, digits, `_` and
   * `-`, up to 64.
   */
  match: (url: string) => string | undefined;
  /** The iframe URL for an id, absolute https, or undefined to refuse the id. */
  src: (id: string) => string | undefined;
}

/** A video on a provider's site, as `embedFromUrl` finds it. */
export interface EmbedRef {
  provider: string;
  id: string;
}

/** An `embed` node's attributes, in the form the editor stores them. */
export interface EmbedAttributes extends EmbedRef {
  /** The iframe's title, read out by screen readers. Default the provider's title. */
  title: string | null;
  width: number | null;
  height: number | null;
}

const EMBED_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
/**
 * Embed paths that look like an id but aren't one: a playlist
 * (`/embed/videoseries?list=`) and a channel's live stream
 * (`/embed/live_stream?channel=`). Their player needs the query, which is not
 * kept, so they are refused rather than stored as a broken player.
 */
const YOUTUBE_NOT_IDS = new Set(['videoseries', 'live_stream']);

const YOUTUBE_URLS = [
  /^(?:https?:\/\/)?(?:(?:www|m)\.)?youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|embed\/|shorts\/|live\/|v\/)([A-Za-z0-9_-]{11})(?=[?&#/]|$)/i,
  /^(?:https?:\/\/)?youtu\.be\/([A-Za-z0-9_-]{11})(?=[?#/]|$)/i,
];

// The id may be followed by one slash, then only a query or fragment: an
// unlisted video's `/<hash>` segment fails the match.
const VIMEO_URLS = [
  /^(?:https?:\/\/)?(?:www\.)?vimeo\.com\/(?:channels\/[A-Za-z0-9_-]+\/|groups\/[A-Za-z0-9_-]+\/videos\/|album\/\d+\/video\/)?(\d{1,12})(?=\/?(?:[?#]|$))/i,
  /^(?:https?:\/\/)?player\.vimeo\.com\/video\/(\d{1,12})(?=\/?(?:[?#]|$))/i,
];

/** The `h=` query parameter, which carries an unlisted video's hash. */
const VIMEO_HASH = /[?&]h=/i;

function firstMatch(patterns: readonly RegExp[], url: string): string | undefined {
  for (const pattern of patterns) {
    const id = pattern.exec(url)?.[1];
    if (id !== undefined) return id;
  }
  return undefined;
}

/**
 * YouTube, played from youtube-nocookie.com, which sets no cookies until the
 * video plays. Single videos only: playlist and live-channel links are refused.
 */
export const YOUTUBE: EmbedProvider = Object.freeze({
  name: 'youtube',
  title: 'YouTube video',
  match: (url: string) => firstMatch(YOUTUBE_URLS, url),
  src: (id: string) =>
    YOUTUBE_ID.test(id) && !YOUTUBE_NOT_IDS.has(id)
      ? `https://www.youtube-nocookie.com/embed/${id}`
      : undefined,
});

/**
 * Vimeo, played from player.vimeo.com. Public videos only: an unlisted video's
 * link carries a hash the player needs, which is not kept, so it is refused.
 */
export const VIMEO: EmbedProvider = Object.freeze({
  name: 'vimeo',
  title: 'Vimeo video',
  match: (url: string) => (VIMEO_HASH.test(url) ? undefined : firstMatch(VIMEO_URLS, url)),
  src: (id: string) => (/^\d{1,12}$/.test(id) ? `https://player.vimeo.com/video/${id}` : undefined),
});

/** The providers built in, in the order `embedFromUrl` tries them. */
export const BUILT_IN_EMBEDS: readonly EmbedProvider[] = Object.freeze([YOUTUBE, VIMEO]);

/** The providers a block may use, by name, as the renderer and the editor look them up. */
export type EmbedProviders = ReadonlyMap<string, EmbedProvider>;

/**
 * The built-in providers plus yours, by name. One of yours with a built-in's
 * name replaces it. Throws a `RangeError` for a bad name.
 */
export function embedProviders(extra: readonly EmbedProvider[] = []): EmbedProviders {
  const map = new Map<string, EmbedProvider>();
  for (const provider of [...BUILT_IN_EMBEDS, ...extra]) {
    if (!PROVIDER_NAME.test(provider.name)) {
      throw new RangeError(
        `Embed provider names are lower case letters, digits and hyphens, got ${provider.name}`
      );
    }
    map.set(provider.name, provider);
  }
  return map;
}

/** The iframe URL for a stored provider and id, or undefined when either is refused. */
function embedSrc(providers: EmbedProviders, provider: unknown, id: unknown): string | undefined {
  if (typeof provider !== 'string' || typeof id !== 'string' || !EMBED_ID.test(id))
    return undefined;
  const known = providers.get(provider);
  return known === undefined ? undefined : httpsUrl(known.src(id));
}

/**
 * The provider and video id in a URL someone pasted, from a watch, share,
 * shorts or embed link, or undefined when no provider takes it. The built-in
 * providers are YouTube and Vimeo; pass your own to try them too.
 */
export function embedFromUrl(
  url: unknown,
  providers: readonly EmbedProvider[] = []
): EmbedRef | undefined {
  return matchEmbed(url, embedProviders(providers));
}

/** `embedFromUrl` against providers already looked up. */
export function matchEmbed(url: unknown, providers: EmbedProviders): EmbedRef | undefined {
  const cleaned = cleanUrl(url);
  if (cleaned === undefined) return undefined;
  for (const provider of providers.values()) {
    const id = provider.match(cleaned);
    if (id !== undefined && embedSrc(providers, provider.name, id) !== undefined) {
      return { provider: provider.name, id };
    }
  }
  return undefined;
}

/**
 * The attributes in stored form, or undefined when the embed can't be shown:
 * an unknown provider, or an id it refuses. A bad title or size is dropped.
 */
export function embedAttributes(
  value: unknown,
  providers: EmbedProviders
): EmbedAttributes | undefined {
  const attrs = attributeRecord(value);
  const provider = attrs['provider'];
  const id = attrs['id'];
  if (embedSrc(providers, provider, id) === undefined) return undefined;
  return {
    provider: provider as string,
    id: id as string,
    title: plainText(attrs['title']),
    width: dimension(attrs['width']) ?? null,
    height: dimension(attrs['height']) ?? null,
  };
}

/** What a player may use. Camera, microphone and location are not on it. */
const ALLOW =
  'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share';

/** `<iframe>` with the URL built by the provider, lazy loaded. */
export function embedElement(attrs: EmbedAttributes, providers: EmbedProviders): BlockElement {
  const provider = providers.get(attrs.provider);
  return {
    tag: 'iframe',
    attributes: {
      src: embedSrc(providers, attrs.provider, attrs.id),
      title: attrs.title ?? provider?.title ?? attrs.provider,
      width: attrs.width ?? undefined,
      height: attrs.height ?? undefined,
      loading: 'lazy',
      referrerpolicy: 'strict-origin-when-cross-origin',
      allow: ALLOW,
      allowfullscreen: true,
    },
  };
}
