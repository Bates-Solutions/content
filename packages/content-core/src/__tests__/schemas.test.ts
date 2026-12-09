import { describe, expect, it } from 'vitest';
import { articleSchema, bodySchema, pageSchema, slugSchema } from '../schemas.js';

const body = {
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Hello' }] },
    {
      type: 'paragraph',
      content: [{ type: 'text', text: 'World', marks: [{ type: 'bold' }] }],
    },
  ],
};

const article = {
  id: '01JF0000000000000000000000',
  slug: 'hello-world',
  title: 'Hello World',
  body,
  authorIds: ['a-1'],
  categoryIds: [],
  tagIds: [],
  status: 'draft',
  ownerId: 'a-1',
  createdAt: '2026-12-09T12:00:00.000Z',
  updatedAt: '2026-12-09T12:00:00-08:00',
};

describe('articleSchema', () => {
  it('accepts a minimal draft', () => {
    expect(articleSchema.parse(article)).toEqual(article);
  });

  it('requires at least one author', () => {
    expect(articleSchema.safeParse({ ...article, authorIds: [] }).success).toBe(false);
  });

  it('rejects an unknown status', () => {
    expect(articleSchema.safeParse({ ...article, status: 'pending' }).success).toBe(false);
  });

  it('rejects a timestamp without an offset', () => {
    expect(articleSchema.safeParse({ ...article, createdAt: '2026-12-09 12:00' }).success).toBe(
      false
    );
  });
});

describe('pageSchema', () => {
  it('accepts a nested page', () => {
    const { authorIds: _a, categoryIds: _c, tagIds: _t, ...rest } = article;
    expect(pageSchema.safeParse({ ...rest, slug: 'team', parentId: 'p-about' }).success).toBe(true);
  });
});

describe('slugSchema', () => {
  it.each([
    ['hello-world', true],
    ['Hello-World', false],
    ['', false],
  ])('%j valid: %s', (slug, valid) => {
    expect(slugSchema.safeParse(slug).success).toBe(valid);
  });
});

describe('bodySchema', () => {
  it('requires a doc root', () => {
    expect(bodySchema.safeParse({ type: 'paragraph', content: [] }).success).toBe(false);
  });

  it('rejects a nested node with no type', () => {
    expect(bodySchema.safeParse({ type: 'doc', content: [{ content: [] }] }).success).toBe(false);
  });
});
