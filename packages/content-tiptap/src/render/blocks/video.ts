import { dimension, httpsUrl } from '../html.js';
import { attributeRecord, type BlockElement } from './element.js';

/** A `video` node's attributes, in the form the editor stores them. */
export interface VideoAttributes {
  /** Absolute https URL of the video file. */
  src: string;
  /** Absolute https URL of the image shown before it plays. */
  poster: string | null;
  width: number | null;
  height: number | null;
  muted: boolean;
  loop: boolean;
  /** Plays in place on phones rather than full screen. */
  playsinline: boolean;
  /** Starts on its own. Kept only on a muted video. */
  autoplay: boolean;
}

/**
 * The attributes in stored form, or undefined when the video can't be shown:
 * its `src` is not an absolute https URL. A bad poster or size is dropped, and
 * `autoplay` is turned off unless the video is muted.
 */
export function videoAttributes(value: unknown): VideoAttributes | undefined {
  const attrs = attributeRecord(value);
  const src = httpsUrl(attrs['src']);
  if (src === undefined) return undefined;
  const muted = attrs['muted'] === true;
  return {
    src,
    poster: httpsUrl(attrs['poster']) ?? null,
    width: dimension(attrs['width']) ?? null,
    height: dimension(attrs['height']) ?? null,
    muted,
    loop: attrs['loop'] === true,
    playsinline: attrs['playsinline'] === true,
    autoplay: muted && attrs['autoplay'] === true,
  };
}

/** `<video controls>`, with the player's own controls always on. */
export function videoElement(attrs: VideoAttributes): BlockElement {
  return {
    tag: 'video',
    attributes: {
      src: attrs.src,
      poster: attrs.poster ?? undefined,
      width: attrs.width ?? undefined,
      height: attrs.height ?? undefined,
      controls: true,
      muted: attrs.muted,
      loop: attrs.loop,
      playsinline: attrs.playsinline,
      autoplay: attrs.autoplay,
    },
  };
}
