import { describe, expect, it } from 'vitest';
import { escapeXml, textElement, utf8Length } from '../xml.js';

describe('escapeXml', () => {
  it('escapes markup characters', () => {
    expect(escapeXml(`Fish & chips <b>"hot"</b> 'now'`)).toBe(
      'Fish &amp; chips &lt;b&gt;&quot;hot&quot;&lt;/b&gt; &apos;now&apos;'
    );
  });

  it('escapes an existing entity again, so text round-trips', () => {
    expect(escapeXml('&amp;')).toBe('&amp;amp;');
  });

  it('keeps tabs, line breaks and characters outside the BMP', () => {
    expect(escapeXml('a\tb\nc\rd 😀 é')).toBe('a\tb\nc\rd 😀 é');
  });

  it('drops characters XML 1.0 forbids', () => {
    expect(escapeXml('a\u0000b\u0008c\u000bd\u001fe￾f￿g')).toBe('abcdefg');
    expect(escapeXml('lone \uD800 high, lone \uDC00 low')).toBe('lone  high, lone  low');
  });
});

describe('textElement', () => {
  it('wraps escaped text', () => {
    expect(textElement('loc', 'https://example.com/?a=1&b=2')).toBe(
      '<loc>https://example.com/?a=1&amp;b=2</loc>'
    );
  });
});

describe('utf8Length', () => {
  it('counts UTF-8 bytes', () => {
    expect(utf8Length('')).toBe(0);
    expect(utf8Length('abc')).toBe(3);
    expect(utf8Length('é')).toBe(2);
    expect(utf8Length('€')).toBe(3);
    expect(utf8Length('😀')).toBe(4);
  });
});
