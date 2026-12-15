import type { Article, Author, Category, Page, Tag } from '@bates-solutions/content-core';
import type { SiteConfig } from '../site.js';

const doc = { type: 'doc' as const, content: [] };

export function article(id: string, fields: Partial<Article> = {}): Article {
  return {
    id,
    slug: id,
    title: `Article ${id}`,
    body: doc,
    authorIds: ['a1'],
    categoryIds: [],
    tagIds: [],
    status: 'published',
    ownerId: 'a1',
    publishedAt: '2026-12-01T10:00:00.000Z',
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...fields,
  };
}

export function page(id: string, fields: Partial<Page> = {}): Page {
  return {
    id,
    slug: id,
    title: `Page ${id}`,
    body: doc,
    status: 'published',
    ownerId: 'a1',
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-02T09:00:00.000Z',
    ...fields,
  };
}

export const category = (id: string, parentId?: string): Category =>
  parentId === undefined
    ? { id, slug: id, name: `Category ${id}` }
    : { id, slug: id, name: `Category ${id}`, parentId };
export const tag = (id: string): Tag => ({ id, slug: id, name: `Tag ${id}` });
export const author = (id: string): Author => ({ id, slug: id, name: `Author ${id}` });

export const ORIGIN = 'https://example.com';

/** A site with every URL builder, on {@link ORIGIN}. */
export function site(fields: Partial<SiteConfig> = {}): SiteConfig {
  return {
    origin: ORIGIN,
    name: 'Example',
    urls: {
      article: (a) => `${ORIGIN}/posts/${a.slug}`,
      page: (p, ancestors) => `${ORIGIN}/${[...ancestors, p].map((x) => x.slug).join('/')}`,
      category: (c, ancestors) =>
        `${ORIGIN}/category/${[...ancestors, c].map((x) => x.slug).join('/')}`,
      tag: (t) => `${ORIGIN}/tag/${t.slug}`,
      author: (a) => `${ORIGIN}/author/${a.slug}`,
    },
    ...fields,
  };
}
