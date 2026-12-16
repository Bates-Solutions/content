// The media commands in TipTap's command types, for this package's own type
// check and tests. No module imports this file, so it stays out of what JSR
// publishes, which refuses a package that augments another; apps add the same
// augmentation themselves (see MediaCommands).
import type { MediaCommands } from './media.js';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    contentMedia: MediaCommands<ReturnType>;
  }
}
