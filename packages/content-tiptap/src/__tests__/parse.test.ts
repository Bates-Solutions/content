import type { BodyNode } from '@bates-solutions/content-core';
import { describe, expect, it } from 'vitest';
import { EMPTY_BODY, parseBody, renderBody } from '../render/index.js';
import { doc, node, p, text } from './fixtures.js';

describe('parseBody', () => {
  it('returns a valid body as is', () => {
    const body = doc(p(text('x', 'bold')));
    expect(parseBody(JSON.parse(JSON.stringify(body)))).toEqual(body);
  });

  it.each([
    ['undefined', undefined],
    ['a string', '<p>x</p>'],
    ['a root that is not doc', { type: 'paragraph' }],
    ['content that is not an array', { type: 'doc', content: {} }],
    ['a node with an empty type', { type: 'doc', content: [{ type: '' }] }],
  ])('throws a TypeError for %s', (_label, value) => {
    expect(() => parseBody(value)).toThrow(TypeError);
  });

  it('throws for a body nested too deep', () => {
    let deep: BodyNode = text('x');
    for (let i = 0; i < 100; i += 1) deep = node('blockquote', undefined, deep);
    expect(() => parseBody(doc(deep))).toThrow(/nested deeper/);
  });
});

describe('EMPTY_BODY', () => {
  it('is one empty paragraph', () => {
    expect(parseBody(EMPTY_BODY)).toEqual(doc(p()));
    expect(renderBody(EMPTY_BODY)).toBe('<p></p>');
  });

  it('cannot be changed', () => {
    expect(Object.isFrozen(EMPTY_BODY)).toBe(true);
    expect(Object.isFrozen(EMPTY_BODY.content)).toBe(true);
    expect(Object.isFrozen(EMPTY_BODY.content[0])).toBe(true);
  });
});
