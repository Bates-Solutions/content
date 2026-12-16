import { describe, expect, it } from 'vitest';
import { bodyText } from '../render/index.js';
import { doc, image, link, node, p, text } from './fixtures.js';

describe('bodyText', () => {
  it('returns nothing for an empty body', () => {
    expect(bodyText(doc())).toBe('');
    expect(bodyText(doc(p()))).toBe('');
  });

  it('separates blocks with a blank line', () => {
    expect(
      bodyText(doc(node('heading', { level: 2 }, text('Title')), p(text('One')), p(text('Two'))))
    ).toBe('Title\n\nOne\n\nTwo');
  });

  it('joins inline text and ignores marks', () => {
    expect(bodyText(doc(p(text('Hot '), text('sauce', 'bold', link('/p')), text('!'))))).toBe(
      'Hot sauce!'
    );
  });

  it('turns a line break into a newline', () => {
    expect(bodyText(doc(p(text('a'), node('hardBreak'), text('b'))))).toBe('a\nb');
  });

  it('puts list items, nested ones included, on their own lines', () => {
    const item = (value: string, ...rest: ReturnType<typeof node>[]) =>
      node('listItem', undefined, p(text(value)), ...rest);
    const nested = node('orderedList', undefined, item('a1'), item('a2'));
    expect(
      bodyText(
        doc(
          p(text('Before')),
          node('bulletList', undefined, item('a', nested), item('b')),
          p(text('After'))
        )
      )
    ).toBe('Before\n\na\na1\na2\nb\n\nAfter');
  });

  it('keeps code block text with its newlines', () => {
    expect(bodyText(doc(node('codeBlock', { language: 'js' }, text('a\nb'))))).toBe('a\nb');
  });

  it('skips images, rules and empty paragraphs', () => {
    expect(
      bodyText(
        doc(
          p(text('a')),
          image({ src: 'https://x.test/a.png' }),
          node('horizontalRule'),
          p(),
          p(text('b'))
        )
      )
    ).toBe('a\n\nb');
  });

  it('keeps your own inline nodes with content in their line', () => {
    const mention = node('mention', { id: 'u1' }, text('@bob'));
    expect(bodyText(doc(p(text('Hi '), mention, text(' there')), p(text('Next'))))).toBe(
      'Hi @bob there\n\nNext'
    );
  });

  it('keeps a paragraph of inline nodes with content on one line', () => {
    const mention = (name: string) => node('mention', undefined, text(name));
    expect(
      bodyText(doc(p(mention('@a'), text(' '), mention('@b')), p(mention('@c'), mention('@d'))))
    ).toBe('@a @b\n\n@c@d');
  });

  it('separates inline runs from blocks in a mixed node', () => {
    expect(bodyText(doc(node('callout', undefined, text('Summary'), p(text('Body')))))).toBe(
      'Summary\n\nBody'
    );
    expect(
      bodyText(
        doc(node('listItem', undefined, text('lead '), text('in'), p(text('para')), text('tail')))
      )
    ).toBe('lead in\npara\ntail');
  });

  it('keeps the text of your own node types', () => {
    expect(bodyText(doc(node('callout', undefined, p(text('Note'))), p(text('x'))))).toBe(
      'Note\n\nx'
    );
  });

  it('keeps text as written, markup characters included', () => {
    expect(bodyText(doc(p(text('a < b & "c"'))))).toBe('a < b & "c"');
  });

  it('throws a TypeError for an invalid body', () => {
    expect(() => bodyText({ type: 'paragraph' } as never)).toThrow(TypeError);
  });
});
