/**
 * Characters XML 1.0 does not allow anywhere in a document: C0 controls other
 * than tab, newline and carriage return, lone surrogates, U+FFFE and U+FFFF.
 * Titles pasted from word processors carry them, and one would make the whole
 * feed or sitemap unreadable, so they are dropped.
 */
const NOT_XML = /[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu;

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
};

/** Text with the characters XML forbids dropped, for CDATA and other unescaped output. */
export function xmlText(value: string): string {
  return value.replace(NOT_XML, '');
}

/** Text or an attribute value made safe for XML: escaped, with forbidden characters dropped. */
export function escapeXml(value: string): string {
  return xmlText(value).replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

/** `<name>text</name>`, with the text escaped. */
export function textElement(name: string, text: string): string {
  return `<${name}>${escapeXml(text)}</${name}>`;
}

/** Bytes `value` takes as UTF-8, without TextEncoder (not in every runtime's types). */
export function utf8Length(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';
