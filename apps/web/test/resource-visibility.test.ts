import { afterEach, expect, it, vi } from 'vitest';

import { fetchResources } from '@animegarden/client';
import { getFetchOptions } from '../src/markdown/shared.server';
import { isDetailHidden } from '../src/query/detail';

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])(
  'requests resource filters and headers once with internal=%s',
  async (internal) => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        resources: [],
        pagination: { anchor: 1782864000000, limit: 12, nextCursor: null, complete: true },
        filter: {},
        timestamp: '2026-01-02T03:04:05Z'
      })
    );
    vi.stubGlobal('fetch', upstream);
    const result = await fetchResources({
      ...(internal ? getFetchOptions() : { timeout: 30_000 }),
      limit: 12,
      tracker: true,
      headers: { 'x-test': 'preserved' }
    });
    expect(result.ok).toBe(true);
    expect(upstream).toHaveBeenCalledOnce();
    const [input, init] = upstream.mock.calls[0];
    const url = new URL(String(input));
    expect(url.searchParams.get('internal')).toBe(internal ? 'true' : null);
    expect(url.searchParams.get('tracker')).toBe('true');
    expect(url.searchParams.get('limit')).toBe('12');
    expect(new Headers(init?.headers).get('x-test')).toBe('preserved');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  }
);

it('only hides a resource when the internal flag is explicitly true', () => {
  expect(isDetailHidden({})).toBe(false);
  expect(isDetailHidden({ isDetailHidden: false })).toBe(false);
  expect(isDetailHidden({ isDetailHidden: true })).toBe(true);
});
