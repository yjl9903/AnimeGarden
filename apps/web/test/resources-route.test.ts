import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

const { setCacheControl, setErrorResponse, fetchResourcesFn } = vi.hoisted(() => ({
  setCacheControl: vi.fn(),
  setErrorResponse: vi.fn(),
  fetchResourcesFn: vi.fn()
}));
vi.mock('~/pages/resources.($page)/route', () => ({ default: () => null }));
vi.mock('~/query/proxy', () => ({ fetchResourcesFn }));
vi.mock('~/utils/response', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/utils/response')>()),
  setCacheControl,
  setErrorResponse
}));

import { loader as legacyPageLoader } from '../src/routes/resources/$page';
import { Route as resourcesRoute, loader } from '../src/routes/resources/index';
import { flattenResourcePages, resourcesListQueryOptions } from '../src/query/animegarden';

const anchor = Date.parse('2026-07-01');
let queryClient: QueryClient;
beforeEach(() => {
  vi.clearAllMocks();
  queryClient = new QueryClient();
  fetchResourcesFn.mockResolvedValue({
    ok: true,
    resources: [],
    pagination: { page: 1, pageSize: 100, complete: true },
    filter: { types: ['动画'], fansubs: ['resolved'] },
    timestamp: new Date(anchor),
    error: undefined
  });
});
afterEach(() => queryClient.clear());

describe('resources route loader', () => {
  it.each(['missing response', 'empty cache pages'])(
    'keeps the requested filter and disables caching for %s',
    async (scenario) => {
      const filter = { types: ['动画'] };
      const { queryKey } = resourcesListQueryOptions(filter);
      if (scenario === 'empty cache pages') {
        queryClient.setQueryData(queryKey, { pages: [], pageParams: [] });
      } else {
        fetchResourcesFn.mockResolvedValueOnce(undefined);
      }
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const result = await loader({
          context: { queryClient },
          location: { href: '/resources?type=动画' }
        });
        expect(result).toMatchObject({ hasResults: false, filter, requestedFilter: filter });
        expect(setErrorResponse).toHaveBeenCalledWith(500);
        expect(setCacheControl).not.toHaveBeenCalled();
        expect(flattenResourcePages(queryClient.getQueryData(queryKey)!)).toMatchObject({
          ok: false,
          code: 'INVALID_RESPONSE',
          resources: []
        });
      } finally {
        log.mockRestore();
      }
    }
  );

  it('uses filter-only loader dependencies', () => {
    expect(
      resourcesRoute.options.loaderDeps!({
        search: { type: '动画', fansub: 'ANi', cursor: 'next', limit: '1' }
      } as never)
    ).toEqual({ fansub: 'ANi', type: '动画' });
  });

  it('redirects legacy paths without retaining cursor state', () => {
    try {
      legacyPageLoader({
        params: { page: '4' },
        location: { searchStr: '?fansub=ANi&page=2&cursor=next&limit=1' }
      });
      throw new Error('Expected redirect');
    } catch (response) {
      expect(response).toBeInstanceOf(Response);
      expect((response as Response).status).toBe(308);
      expect(response).toMatchObject({
        options: { to: '/resources', replace: true, search: { fansub: 'ANi' } }
      });
    }
  });

  it.each(['magnet:', 'NaN', 'Infinity', '-1', '0', '0.5', '9007199254740992'])(
    'keeps the non-cacheable 404 for %s',
    (page) => {
      expect(() => legacyPageLoader({ params: { page }, location: { searchStr: '' } })).toThrow(
        expect.objectContaining({
          data: { kind: 'page' },
          headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }
        })
      );
      expect(fetchResourcesFn).not.toHaveBeenCalled();
    }
  );

  it('keeps the resolved filter for SEO and the original input for the observer', async () => {
    const result = await loader({
      context: { queryClient },
      location: {
        href: 'https://animes.garden/resources?type=动画&page=2&pageSize=10&cursor=foo&limit=1'
      }
    });
    expect(result.filter).toEqual({ types: ['动画'], fansubs: ['resolved'] });
    expect(result.requestedFilter).toEqual({ types: ['动画'] });
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
    expect(setErrorResponse).not.toHaveBeenCalled();
    expect(setCacheControl).toHaveBeenCalled();
  });

  it('shares a filter-only list cache across URL limits and continuation parameters', async () => {
    for (const search of ['', '?limit=1&cursor=old', '?limit=100']) {
      await loader({
        context: { queryClient },
        location: { href: 'https://animes.garden/resources' + search }
      });
    }
    expect(
      queryClient
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey)
    ).toStrictEqual([['api', 'resources', 'infinite', {}]]);
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
    expect(fetchResourcesFn.mock.calls[0][0].data.filter).toStrictEqual({});
  });

  it('starts with a single unpositioned request', async () => {
    await loader({
      context: { queryClient },
      location: { href: 'https://animes.garden/resources?type=动画' }
    });
    expect(fetchResourcesFn.mock.calls[0][0].data.filter).toEqual({
      types: ['动画']
    });
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
  });
});
