import { describe, expect, it, vi } from 'vitest';
import { createIndexNowHook } from '../hook.js';

interface Post {
  slug: string;
}

function setup(urlFor: (post: Post) => string = (p) => `https://www.example.com/blog/${p.slug}`) {
  const fetchMock = vi.fn((_url: string, _init: RequestInit) =>
    Promise.resolve(new Response(null, { status: 202 }))
  );
  const hook = createIndexNowHook<Post>(
    {
      key: '0123456789abcdef',
      host: 'www.example.com',
      fetch: fetchMock as unknown as typeof fetch,
      sleep: () => Promise.resolve(),
    },
    { urlFor, relatedUrls: () => ['https://www.example.com/blog'] }
  );
  const sent = (call = 0) =>
    (
      JSON.parse((fetchMock.mock.calls[call]?.[1] as RequestInit).body as string) as {
        urlList: string[];
      }
    ).urlList;
  return { hook, fetchMock, sent };
}

describe('createIndexNowHook', () => {
  it('submits the item and related pages on publish', async () => {
    const { hook, sent } = setup();
    expect((await hook.published({ slug: 'hello' })).submitted).toBe(2);
    expect(sent()).toStrictEqual([
      'https://www.example.com/blog/hello',
      'https://www.example.com/blog',
    ]);
  });

  it('submits the item on unpublish so engines drop it', async () => {
    const { hook, sent } = setup();
    await hook.unpublished({ slug: 'hello' });
    expect(sent()).toContain('https://www.example.com/blog/hello');
  });

  it('submits both URLs on a slug change', async () => {
    const { hook, sent } = setup();
    await hook.urlChanged({ slug: 'new' }, 'https://www.example.com/blog/old');
    expect(sent()).toStrictEqual([
      'https://www.example.com/blog/new',
      'https://www.example.com/blog/old',
      'https://www.example.com/blog',
    ]);
  });

  it('resolves without sending when urlFor throws', async () => {
    const { hook, fetchMock } = setup(() => {
      throw new Error('no slug');
    });
    await expect(hook.published({ slug: '' })).resolves.toMatchObject({ submitted: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
