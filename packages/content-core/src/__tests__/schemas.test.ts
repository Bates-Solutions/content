import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  MAX_ARTICLE_AUTHORS,
  MAX_ARTICLE_CATEGORIES,
  MAX_ARTICLE_TAGS,
  MAX_ARTICLE_TERMS,
  MAX_BODY_DEPTH,
  articleSchema,
  bodySchema,
  hasPage,
  imageSchema,
  pageSchema,
  slugSchema,
} from '../schemas.js';

function nested(depth: number): unknown {
  let node: unknown = { type: 'text', text: 'deep' };
  for (let i = 0; i < depth; i++) node = { type: 'blockquote', content: [node] };
  return { type: 'doc', content: [node] };
}

describe('bodySchema depth', () => {
  it('accepts a body at the depth limit', () => {
    expect(bodySchema.safeParse(nested(MAX_BODY_DEPTH - 1)).success).toBe(true);
  });

  it('fails, without throwing, on a body nested 20,000 deep', () => {
    expect(bodySchema.safeParse(nested(20_000)).success).toBe(false);
  });
});

describe('imageSchema', () => {
  it.each([
    ['https://cdn.example.com/a.jpg', true],
    ['http://example.com/a.jpg', true],
    ['javascript:alert(1)', false],
    ['data:image/png;base64,AAAA', false],
  ])('%s valid: %s', (url, valid) => {
    expect(imageSchema.safeParse({ url, alt: '' }).success).toBe(valid);
  });
});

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

describe('externalUrl', () => {
  it.each([
    ['https://news.example.com/story', true],
    ['HTTPS://news.example.com/story', true],
    ['http://news.example.com/story', false],
    ['https:news.example.com/story', false],
    ['https:/story', false],
    ['/posts/local', false],
    ['javascript:alert(1)', false],
    ['data:text/html,hi', false],
    [`https://example.com/${'a'.repeat(2000)}`, false],
  ])('%s valid: %s', (externalUrl, valid) => {
    expect(articleSchema.safeParse({ ...article, externalUrl }).success).toBe(valid);
  });

  it('is an article field only: the page schema drops it', () => {
    const { authorIds: _a, categoryIds: _c, tagIds: _t, ...rest } = article;
    const parsed = pageSchema.parse({ ...rest, externalUrl: 'https://example.com/x' });
    expect(parsed).not.toHaveProperty('externalUrl');
  });

  it('takes pages too, which always have a page', () => {
    const { authorIds: _a, categoryIds: _c, tagIds: _t, ...rest } = article;
    expect(hasPage(pageSchema.parse(rest))).toBe(true);
  });

  it('marks an article without one as having a page', () => {
    expect(hasPage(articleSchema.parse(article))).toBe(true);
    expect(
      hasPage(articleSchema.parse({ ...article, externalUrl: 'https://news.example.com/story' }))
    ).toBe(false);
  });
});

describe('seo.canonical', () => {
  it.each([
    ['https://news.example.com/story', true],
    ['https://example.com/posts/hello', true],
    ['http://news.example.com/story', false],
    ['https:news.example.com/story', false],
    ['https:/story', false],
    ['/posts/local', false],
    ['javascript:alert(1)', false],
    [`https://example.com/${'a'.repeat(2000)}`, false],
    ['https://example.com/posts/hello#top', false],
    ['https://news.example.com/a b', false],
    ['https://news.example.com/a"><b>x</b>', false],
    ['https://news.example.com\\story', false],
    ['https://news.example.com/a%20b?q=1&r=%22', true],
  ])('%s valid: %s', (canonical, valid) => {
    expect(articleSchema.safeParse({ ...article, seo: { canonical } }).success).toBe(valid);
  });

  it('is kept on articles and pages', () => {
    const seo = { canonical: 'https://news.example.com/story' };
    expect(articleSchema.parse({ ...article, seo }).seo).toStrictEqual(seo);
    const { authorIds: _a, categoryIds: _c, tagIds: _t, ...rest } = article;
    expect(pageSchema.parse({ ...rest, seo }).seo).toStrictEqual(seo);
  });
});

describe('fragments', () => {
  it('stay allowed in externalUrl', () => {
    const externalUrl = 'https://news.example.com/story#part';
    expect(articleSchema.safeParse({ ...article, externalUrl }).success).toBe(true);
  });
});

describe('extending', () => {
  it('keeps object methods, so a host can add its own fields', () => {
    const withLegacyId = articleSchema.extend({ legacyId: z.string() });
    expect(withLegacyId.parse({ ...article, legacyId: 'wp-42' }).legacyId).toBe('wp-42');
    expect(withLegacyId.safeParse(article).success).toBe(false);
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

describe('article term lists', () => {
  const ids = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, i) => `${prefix}-${String(i)}`);

  it('caps the lists at 30 terms in all', () => {
    expect(MAX_ARTICLE_TERMS).toBe(30);
  });

  it.each([
    ['authorIds', MAX_ARTICLE_AUTHORS, 'a'],
    ['categoryIds', MAX_ARTICLE_CATEGORIES, 'c'],
    ['tagIds', MAX_ARTICLE_TAGS, 't'],
  ])('accepts %s at its limit (%i) and refuses one more', (field, max, prefix) => {
    expect(articleSchema.safeParse({ ...article, [field]: ids(max, prefix) }).success).toBe(true);
    expect(articleSchema.safeParse({ ...article, [field]: ids(max + 1, prefix) }).success).toBe(
      false
    );
  });

  it('accepts every list full at once', () => {
    const full = {
      ...article,
      authorIds: ids(MAX_ARTICLE_AUTHORS, 'a'),
      categoryIds: ids(MAX_ARTICLE_CATEGORIES, 'c'),
      tagIds: ids(MAX_ARTICLE_TAGS, 't'),
    };
    expect(articleSchema.safeParse(full).success).toBe(true);
  });

  it.each(['authorIds', 'categoryIds', 'tagIds'])('refuses a repeated id in %s', (field) => {
    expect(articleSchema.safeParse({ ...article, [field]: ['x', 'y', 'x'] }).success).toBe(false);
  });

  it('lets hosts extend the article schema at runtime', () => {
    const extended = articleSchema.extend({ legacyId: z.string() });
    expect(extended.parse({ ...article, legacyId: 'wp-12' })).toEqual({
      ...article,
      legacyId: 'wp-12',
    });
    expect(extended.safeParse({ ...article, legacyId: 'wp-12', tagIds: ['t', 't'] }).success).toBe(
      false
    );
  });
});
