import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
import { fetch as expoFetch } from 'expo/fetch';
import { scopedViewerFetch } from './scopedFetch';

describe('native scoped viewer requests', () => {
  beforeEach(() => vi.mocked(expoFetch).mockReset());
  it('uses an explicit no-cookie, no-redirect native fetch and preserves Retry-After only', async () => {
    vi.mocked(expoFetch).mockResolvedValueOnce(new Response('{"ok":true}', {
      status: 200, headers: { 'Retry-After': '3', 'Set-Cookie': 'secret=bad' },
    }) as unknown as Awaited<ReturnType<typeof expoFetch>>);
    const response = await scopedViewerFetch('https://breeze.example/viewer/session', {
      method: 'GET', headers: { Authorization: 'Bearer scoped' },
    }, 1000);
    expect(vi.mocked(expoFetch)).toHaveBeenCalledWith('https://breeze.example/viewer/session', expect.objectContaining({
      credentials: 'omit', redirect: 'error', headers: { Authorization: 'Bearer scoped' },
    }));
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get('retry-after')).toBe('3');
    expect(response.headers.get('set-cookie')).toBeNull();
  });
  it('rejects oversized response headers and streamed content', async () => {
    vi.mocked(expoFetch).mockResolvedValueOnce(new Response('x', {
      headers: { 'content-length': '999999999' },
    }) as unknown as Awaited<ReturnType<typeof expoFetch>>);
    await expect(scopedViewerFetch('https://breeze.example/session', {}, 1000)).rejects.toThrow('too large');
    vi.mocked(expoFetch).mockResolvedValueOnce(new Response('x'.repeat(2 * 1024 * 1024 + 1)) as unknown as Awaited<ReturnType<typeof expoFetch>>);
    await expect(scopedViewerFetch('https://breeze.example/session', {}, 1000)).rejects.toThrow('too large');
  });
});
