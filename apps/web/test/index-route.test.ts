import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

const { fetchResourcesFn, setCacheControl, setErrorResponse } = vi.hoisted(() => ({
  fetchResourcesFn: vi.fn().mockResolvedValue({
    ok: true,
    resources: [],
    pagination: { anchor: 1, limit: 30, nextCursor: null, complete: true },
    timestamp: new Date('2026-07-01T00:00:00.000Z'),
    error: undefined
  }),
  setCacheControl: vi.fn(),
  setErrorResponse: vi.fn()
}));

vi.mock('~/pages/_index/route', () => ({
  default: () => null
}));

vi.mock('../src/query/proxy', () => ({
  fetchResourcesFn,
  fetchTimestampFn: vi.fn(),
  fetchResourceDetailFn: vi.fn(),
  fetchCollectionFn: vi.fn(),
  generateCollectionFn: vi.fn()
}));

vi.mock('~/utils/response', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/response')>()),
  setCacheControl,
  setErrorResponse
}));

import { loader } from '../src/routes/index';
import { ResponseStaleTime } from '../src/utils/response';

describe('index route loader', () => {
  it('keeps the last successful home preview when a stale refresh fails', async () => {
    const queryClient = new QueryClient();
    const input = { context: { queryClient }, location: { href: 'https://animes.garden/' } };
    const updatedAt = Date.now() - ResponseStaleTime.List - 1;
    const queryKey = [
      'api',
      'resources',
      'single',
      { types: ['动画', '合集'], preset: 'bangumi', limit: 30 }
    ];
    const resources = [{ id: 1 }];
    queryClient.setQueryData(queryKey, { ok: true, resources }, { updatedAt });
    queryClient.setQueryData(['api', 'calendar', 'latest'], {
      ok: true,
      season: '2026-07',
      calendar: [[{ id: 1 }]]
    });
    fetchResourcesFn.mockResolvedValueOnce({
      ok: false,
      resources: [],
      error: { message: 'offline' }
    });

    try {
      await expect(loader(input)).resolves.toMatchObject({ ok: true, resources });
      expect(queryClient.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        error: { message: 'offline' },
        dataUpdatedAt: updatedAt
      });
    } finally {
      queryClient.clear();
    }
  });

  it('redirects to latest calendar when home resources are unavailable', async () => {
    const queryClient = {
      query: vi.fn(async (options: { queryKey: readonly unknown[] }) => {
        if (options.queryKey[1] === 'resources') {
          return {
            ok: false,
            code: 'SERVER_ERROR',
            resources: [],
            timestamp: new Date('2026-07-01T00:00:00.000Z'),
            error: new Error('resources unavailable')
          };
        }

        if (options.queryKey[1] === 'calendar') {
          return {
            ok: true,
            season: '2026-07',
            calendar: [[{ id: 1 }]]
          };
        }

        throw new Error(`Unexpected query: ${options.queryKey.join('/')}`);
      })
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    let response: unknown;
    try {
      await loader({
        context: { queryClient: queryClient as unknown as QueryClient },
        location: { href: 'https://animes.garden/' }
      });
    } catch (error) {
      response = error;
    }

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(307);
    expect((response as Response).headers.get('Location')).toBe('/calendar/2026-07');
    expect(warn).toHaveBeenCalledWith(
      '[Home]',
      'redirect to calendar fallback',
      expect.objectContaining({ season: '2026-07', resourcesOk: false })
    );

    warn.mockRestore();
    error.mockRestore();
  });

  it('loads home resources with the short fallback timeout', async () => {
    fetchResourcesFn.mockClear();

    const queryClient = {
      setQueryData: vi.fn(),
      setQueryDefaults: vi.fn(),
      getQueryData: vi.fn(),
      getQueryState: vi.fn(),
      query: vi.fn(async (options: { queryKey: readonly unknown[]; queryFn?: unknown }) => {
        if (options.queryKey[1] === 'resources') {
          expect(options.queryFn).toEqual(expect.any(Function));
          await (
            options.queryFn as (input: { client: QueryClient; signal?: AbortSignal }) => unknown
          )({ client: queryClient as unknown as QueryClient });

          return {
            ok: true,
            resources: [{ id: 1 }],
            timestamp: new Date('2026-07-01T00:00:00.000Z'),
            error: undefined
          };
        }

        if (options.queryKey[1] === 'calendar') {
          return {
            ok: true,
            season: '2026-07',
            calendar: [[{ id: 1 }]]
          };
        }

        throw new Error(`Unexpected query: ${options.queryKey.join('/')}`);
      })
    };

    await loader({
      context: { queryClient: queryClient as unknown as QueryClient },
      location: { href: 'https://animes.garden/' }
    });

    expect(fetchResourcesFn).toHaveBeenCalledWith({
      data: {
        filter: { types: ['动画', '合集'], preset: 'bangumi', limit: 30 },
        timeout: 5000
      },
      signal: undefined
    });
  });
});
