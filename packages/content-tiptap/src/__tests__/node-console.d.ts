// The tests load no Node types. media-editor.test.ts needs only Node's own
// console, which happy-dom logs to, so this types just that module.
declare module 'node:console' {
  const console: Console;
  export default console;
}
