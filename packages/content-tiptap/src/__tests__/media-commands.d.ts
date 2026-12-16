// The media commands in TipTap's command types, added as an app adds them
// (see MediaCommands). The package itself can't: JSR refuses a package that
// augments another, so the source type-checks without this.
import type { MediaCommands } from '../editor/media.js';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    contentMedia: MediaCommands<ReturnType>;
  }
}
