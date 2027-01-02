import {
  dehydrate,
  focusManager,
  hydrate,
  InfiniteQueryObserver,
  onlineManager,
  QueryClient
} from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchTimestampFn, fetchResourcesFn } = vi.hoisted(() => ({
  fetchTimestampFn: vi.fn(),
  fetchResourcesFn: vi.fn()
}));
vi.mock('../src/query/proxy', () => ({ fetchTimestampFn, fetchResourcesFn }));

import {
  flattenResourcePages,
  loadResourceList,
  loadResourcePreview,
  resourcesListQueryOptions,
  resourcesQueryOptions,
  timestampQueryKey,
  timestampQueryOptions
} from '../src/query/animegarden';
import { getTrackingError } from '../src/utils/error';

const A = Date.parse('2026-07-01');
const B = A + 1000;
const next = { before: A, ids: [1] };
const newer = { before: B, ids: [2] };
const filter = { types: ['动画'] };
const options = resourcesListQueryOptions(filter);
const clients: QueryClient[] = [];

function client() {
  const value = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(value);
  return value;
}

/** Exercise the native continuation API without mounting React for each query-level assertion. */
async function fetchNextResourcePage(
  cache: QueryClient,
  input: Parameters<typeof resourcesListQueryOptions>[0]
) {
  const observer = new InfiniteQueryObserver(cache, resourcesListQueryOptions(input));
  try {
    return await observer.fetchNextPage({ cancelRefetch: false });
  } finally {
    observer.destroy();
  }
}

function batch(anchor = A, nextCursor: typeof next | null = null) {
  return {
    ok: true as const,
    resources: nextCursor
      ? [{ id: nextCursor.ids[0], createdAt: new Date(nextCursor.before) }]
      : [],
    pagination: { page: 1, pageSize: 100, complete: nextCursor === null },
    filter: { types: ['动画'] },
    timestamp: new Date(anchor),
    error: undefined
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => vi.resetAllMocks());
afterEach(() => {
  clients.splice(0).forEach((client) => client.clear());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('provider status', () => {
  it('handles missing status results without losing the last successful timestamp', async () => {
    const cache = client();
    const options = { ...timestampQueryOptions(), staleTime: 0 };
    fetchTimestampFn
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ok: true, timestamp: new Date(B) })
      .mockResolvedValueOnce({ ok: 'false' });

    await expect(cache.query(options)).resolves.toMatchObject({
      ok: false,
      code: 'INVALID_RESPONSE',
      timestamp: undefined
    });
    const previous = await cache.query(options);
    await expect(cache.query(options)).rejects.toThrow('fetchTimestampFn');
    expect(cache.getQueryData(options.queryKey)).toBe(previous);
  });

  it('does not confuse a resource request time with a provider update', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch());
    await cache.query(resourcesQueryOptions(filter));
    expect(fetchTimestampFn).not.toHaveBeenCalled();
    expect(cache.getQueryData(timestampQueryKey)).toBeUndefined();
  });

  it('keeps the last successful provider timestamp on errors and stale responses', async () => {
    const cache = client();
    fetchTimestampFn
      .mockResolvedValueOnce({ ok: true, timestamp: new Date(B) })
      .mockResolvedValueOnce({ ok: false, error: { message: 'offline' } })
      .mockResolvedValueOnce({ ok: true, timestamp: new Date(A) });
    const options = { ...timestampQueryOptions(), staleTime: 0 };
    await cache.query(options);
    await expect(cache.query(options)).rejects.toThrow('offline');
    await cache.query(options);
    expect(cache.getQueryData(options.queryKey)?.timestamp).toEqual(new Date(B));
  });
});

/** Simulate the proxy's inclusive time filter without returning any cursor metadata. */
function mockResourceWindow(times: number[]) {
  const rows = times.map((time, id) => ({ id, createdAt: new Date(time) }));
  fetchResourcesFn.mockImplementation(({ data: { filter } }) => {
    const matches = rows.filter(
      ({ createdAt }) =>
        (!filter.before || createdAt <= filter.before) &&
        (!filter.after || createdAt >= filter.after)
    );
    return Promise.resolve({
      ...batch(),
      resources: matches.slice(0, 100),
      pagination: { page: 1, pageSize: 100, complete: matches.length <= 100 },
      filter
    });
  });
}

describe('resource preview navigation', () => {
  it.each([undefined, null, { ok: 'true' }, { ok: true, resources: [] }])(
    'returns a usable failure for an invalid server function result %j',
    async (response) => {
      fetchResourcesFn.mockResolvedValueOnce(response);
      await expect(loadResourcePreview(client(), filter)).resolves.toMatchObject({
        ok: false,
        code: 'INVALID_RESPONSE',
        resources: [],
        filter: undefined,
        pagination: undefined,
        timestamp: undefined,
        error: {
          name: 'Error',
          message: expect.stringContaining('fetchResourcesFn')
        }
      });
    }
  );

  it('retries a failed refresh and replaces the cached preview on recovery', async () => {
    const cache = client();
    const input = { ...filter, limit: 30 };
    const { queryKey } = resourcesQueryOptions(input);
    fetchResourcesFn
      .mockResolvedValueOnce(batch(A, next))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(batch(B, newer));

    const initial = await loadResourcePreview(cache, input);
    await cache.invalidateQueries({ queryKey, refetchType: 'none' });
    expect(await loadResourcePreview(cache, input)).toBe(initial);
    expect((await loadResourcePreview(cache, input)).resources[0].id).toBe(2);
    expect(cache.getQueryState(queryKey)?.error).toBeNull();
  });

  it('does not fall back to a different limit or a cached failure', async () => {
    const cache = client();
    const input = { ...filter, limit: 100 };
    fetchResourcesFn
      .mockResolvedValueOnce(batch(A, next))
      .mockResolvedValueOnce({ ok: false, resources: [], error: { message: 'unavailable' } })
      .mockRejectedValueOnce(new Error('offline'));

    await loadResourcePreview(cache, { ...filter, limit: 30 });
    expect((await loadResourcePreview(cache, input)).ok).toBe(false);
    await cache.invalidateQueries({ queryKey: resourcesQueryOptions(input).queryKey });
    await expect(loadResourcePreview(cache, input)).rejects.toThrow('offline');
  });
});

describe('client-side resource cursors', () => {
  it('drains a complete API window locally, including its final short batch', async () => {
    const cache = client();
    const bounds = { before: new Date(B), after: new Date(A - 1) };
    mockResourceWindow([B + 1, B, ...Array(60).fill(A), A - 1, A - 2]);
    await loadResourceList(cache, bounds);
    await fetchNextResourcePage(cache, bounds);
    const result = await fetchNextResourcePage(cache, bounds);
    const data = flattenResourcePages(result.data!);
    expect(result.data!.pages.map((page) => page.resources.length)).toEqual([30, 30, 2]);
    expect(data.resources.map((row) => row.id)).toEqual(
      Array.from({ length: 62 }, (_, i) => i + 1)
    );
    expect(data.filter).toEqual(bounds);
    expect(result.hasNextPage).toBe(false);
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
    expect(fetchResourcesFn.mock.calls[0][0].data.filter).toStrictEqual(bounds);
  });

  it('hydrates 30 visible rows, uses the buffer through 90, then joins across tied timestamps', async () => {
    const server = client();
    const browser = client();
    const bounds = { before: new Date(B), after: new Date(A - 1) };
    // Ten of the twenty records at A fall on either side of the API window boundary.
    mockResourceWindow([
      B + 1,
      ...Array.from({ length: 90 }, (_, i) => B - i),
      ...Array(20).fill(A),
      ...Array(13).fill(A - 1),
      A - 2
    ]);
    const initial = await loadResourceList(server, bounds);
    expect(flattenResourcePages(initial).resources).toHaveLength(30);
    hydrate(browser, dehydrate(server));
    await loadResourceList(browser, bounds);
    for (const total of [60, 90, 120, 123]) {
      const result = await fetchNextResourcePage(browser, bounds);
      const data = flattenResourcePages(result.data!);
      expect(fetchResourcesFn).toHaveBeenCalledTimes(total <= 90 ? 1 : 2);
      expect(data.resources.map((row) => row.id)).toEqual(
        Array.from({ length: total }, (_, i) => i + 1)
      );
      expect(data.filter).toEqual(bounds);
      expect(result.hasNextPage).toBe(total < 123);
      expect(data.pagination?.complete).toBe(total === 123);
    }
    expect(fetchResourcesFn.mock.calls.map(([call]) => call.data.filter)).toStrictEqual([
      bounds,
      { ...bounds, before: new Date(A) }
    ]);
  });

  it('retains the buffered tail and reports the source of a missing continuation', async () => {
    const cache = client();
    mockResourceWindow(Array.from({ length: 130 }, (_, i) => A - i));
    await loadResourceList(cache, filter);
    await fetchNextResourcePage(cache, filter);
    await fetchNextResourcePage(cache, filter);
    fetchResourcesFn.mockResolvedValueOnce(undefined);
    const failed = await fetchNextResourcePage(cache, filter);
    expect(failed.isFetchNextPageError).toBe(true);
    expect(getTrackingError(failed.error ?? undefined, 'fallback')).toBe(
      'Error: Invalid response from fetchResourcesFn'
    );
    expect(flattenResourcePages(failed.data!).resources).toHaveLength(90);
    const retry = await fetchNextResourcePage(cache, filter);
    expect(flattenResourcePages(retry.data!).resources.map((row) => row.id)).toEqual(
      Array.from({ length: 120 }, (_, i) => i)
    );
    expect(fetchResourcesFn.mock.calls.map(([call]) => call.data.filter.before)).toEqual([
      undefined,
      new Date(A - 99),
      new Date(A - 99)
    ]);
  });

  it('discards buffered rows when refreshing the first batch', async () => {
    const cache = client();
    mockResourceWindow(Array.from({ length: 100 }, (_, i) => A - i));
    await loadResourceList(cache, filter);
    await fetchNextResourcePage(cache, filter);
    mockResourceWindow([B]);
    const refreshed = await cache.infiniteQuery({ ...options, staleTime: 0 });
    const data = flattenResourcePages(refreshed);
    expect(data.resources.map((row) => row.createdAt)).toEqual([new Date(B)]);
    expect(data.pagination?.complete).toBe(true);
    expect(fetchResourcesFn).toHaveBeenCalledTimes(2);
  });

  it('keeps a 30-row preview static while the same filter can scroll to the end', async () => {
    const cache = client();
    mockResourceWindow(Array.from({ length: 63 }, (_, i) => A - i));
    const previewOptions = resourcesQueryOptions({ ...filter, limit: 30 });
    const preview = await cache.query(previewOptions);
    expect(preview.resources).toHaveLength(30);
    expect(preview.pagination?.complete).toBe(false);
    await loadResourceList(cache, filter);
    await fetchNextResourcePage(cache, filter);
    const result = await fetchNextResourcePage(cache, filter);
    expect(flattenResourcePages(result.data!).resources.map((row) => row.id)).toEqual(
      Array.from({ length: 63 }, (_, i) => i)
    );
    expect(result.hasNextPage).toBe(false);
    expect(cache.getQueryData(previewOptions.queryKey)?.resources).toHaveLength(30);
  });

  it('fills large static previews even when a full window has the same timestamp', async () => {
    const cache = client();
    mockResourceWindow([...Array(100).fill(A), A - 1, A - 2]);
    const data = await cache.query(resourcesQueryOptions({ subject: 42, limit: 1000 }));
    expect(data.resources).toHaveLength(102);
    expect(data.pagination?.complete).toBe(true);
    expect(fetchResourcesFn.mock.calls.map(([call]) => call.data.filter)).toStrictEqual([
      { subject: 42 },
      { subject: 42, before: new Date(A) },
      { subject: 42, before: new Date(A - 1) }
    ]);
  });

  it('rejects an ignored boundary without appending repeated records', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A, next)).mockResolvedValueOnce(batch(B, newer));
    await loadResourceList(cache, filter);
    const result = await fetchNextResourcePage(cache, filter);
    expect(result.isFetchNextPageError).toBe(true);
    expect(result.data!.pages).toHaveLength(1);
  });
});

describe('resource list refresh and continuation', () => {
  it.each(['mount', 'focus', 'reconnect', 'invalidate', 'poll'])(
    'refreshes only the first batch on %s, then continues through the new cursor',
    async (trigger) => {
      const cache = client();
      fetchResourcesFn.mockResolvedValueOnce(batch(A, next)).mockResolvedValueOnce(batch(A));
      await loadResourceList(cache, filter);
      await fetchNextResourcePage(cache, filter);
      const before = cache.getQueryData(options.queryKey);
      expect(before?.pages).toHaveLength(2);

      const observer = new InfiniteQueryObserver(cache, options);
      let unsubscribe = () => {};
      cache.mount();
      try {
        if (trigger !== 'mount') {
          unsubscribe = observer.subscribe(() => {});
          // A React render supplies fresh options too; it must not lose the one-page refresh policy.
          observer.setOptions(resourcesListQueryOptions(filter));
        }
        await cache.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
        const response = deferred<ReturnType<typeof batch>>();
        fetchResourcesFn.mockReturnValueOnce(response.promise);

        if (trigger === 'mount') unsubscribe = observer.subscribe(() => {});
        else if (trigger === 'focus') {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        } else if (trigger === 'reconnect') {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else if (trigger === 'invalidate') {
          void cache.invalidateQueries({ queryKey: options.queryKey });
        } else {
          vi.stubGlobal('document', { visibilityState: 'visible' });
          fetchTimestampFn.mockResolvedValueOnce({ ok: true, timestamp: new Date(B) });
          await cache.query({ ...timestampQueryOptions(), staleTime: 0 });
        }

        await vi.waitFor(() => expect(fetchResourcesFn).toHaveBeenCalledTimes(3));
        expect(cache.getQueryData(options.queryKey)).toBe(before);
        expect(fetchResourcesFn.mock.calls[2][0].data.filter).toEqual({ types: ['动画'] });
        response.resolve(batch(B, newer));
        await vi.waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
        expect(cache.getQueryData(options.queryKey)?.pages).toHaveLength(1);
        expect(cache.getQueryData(options.queryKey)?.pageParams).toEqual([undefined]);
        expect(fetchResourcesFn).toHaveBeenCalledTimes(3);

        fetchResourcesFn.mockResolvedValueOnce(batch(B));
        await observer.fetchNextPage({ cancelRefetch: false });
        expect(fetchResourcesFn.mock.calls[3][0].data.filter).toEqual({
          types: ['动画'],
          before: new Date(B)
        });
        expect(cache.getQueryData(options.queryKey)?.pages).toHaveLength(2);
        expect(cache.getQueryData(options.queryKey)?.pageParams).toEqual([undefined, newer]);
      } finally {
        unsubscribe();
        cache.unmount();
        focusManager.setFocused(undefined);
        onlineManager.setOnline(true);
      }
    }
  );

  it('keeps a first-batch error as loader data', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce({
      ok: false,
      resources: [],
      error: { message: 'offline' }
    });
    const result = await loadResourceList(cache, filter);
    expect(result.pages[0].ok).toBe(false);
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
  });

  it('continues using the resolved server filter rather than resolving names again', async () => {
    const cache = client();
    const input = { subject: 'a name' };
    fetchResourcesFn.mockResolvedValueOnce({ ...batch(A, next), filter: { subjects: [42] } });
    await loadResourceList(cache, input);
    fetchResourcesFn.mockResolvedValueOnce(batch(A));
    await fetchNextResourcePage(cache, input);
    expect(fetchResourcesFn.mock.calls[1][0].data.filter).toEqual({
      subjects: [42],
      before: new Date(A)
    });
  });

  it('reuses fresh navigation data for the same filter', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A));
    await loadResourceList(cache, filter);
    await loadResourceList(cache, filter);
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
  });

  it('retains all pages and the upstream error on a failed refresh', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A, next)).mockResolvedValueOnce(batch(A));
    await loadResourceList(cache, filter);
    await fetchNextResourcePage(cache, filter);
    const before = cache.getQueryData(options.queryKey);
    fetchResourcesFn.mockResolvedValueOnce({
      ok: false,
      code: 'SERVER_ERROR',
      error: { name: 'AnimeGardenError', message: '502 Bad Gateway' },
      resources: []
    });
    await expect(cache.infiniteQuery({ ...options, staleTime: 0 })).rejects.toThrow(
      '502 Bad Gateway'
    );
    expect(
      getTrackingError(cache.getQueryState(options.queryKey)?.error ?? undefined, 'fallback')
    ).toBe('AnimeGardenError: 502 Bad Gateway');
    expect(cache.getQueryData(options.queryKey)).toBe(before);
  });

  it('completes navigation with all cached pages when a stale refresh fails', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A, next)).mockResolvedValueOnce(batch(A));
    await loadResourceList(cache, filter);
    await fetchNextResourcePage(cache, filter);
    const before = cache.getQueryData(options.queryKey);
    expect(before?.pages).toHaveLength(2);

    await cache.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
    const updatedAt = cache.getQueryState(options.queryKey)!.dataUpdatedAt;
    fetchResourcesFn.mockResolvedValueOnce({
      ok: false,
      resources: [],
      error: { message: 'offline' }
    });

    expect(await loadResourceList(cache, filter)).toBe(before);
    expect(fetchResourcesFn).toHaveBeenCalledTimes(3);
    expect(cache.getQueryState(options.queryKey)).toMatchObject({
      status: 'error',
      error: { message: 'offline' },
      dataUpdatedAt: updatedAt
    });
  });

  it.each([false, true])(
    'propagates navigation failures without successful cached data (cached failure: %s)',
    async (cachedFailure) => {
      const cache = client();
      if (cachedFailure) {
        fetchResourcesFn.mockResolvedValueOnce({
          ok: false,
          resources: [],
          error: { message: 'initial failure' }
        });
        await loadResourceList(cache, filter);
        await cache.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
      }
      fetchResourcesFn.mockRejectedValueOnce(new Error('offline'));
      await expect(loadResourceList(cache, filter)).rejects.toThrow('offline');
    }
  );

  it.each([[next], [newer]])(
    'ignores a continuation after a same-version refresh returning cursor %s',
    async (nextCursor) => {
      const cache = client();
      const initial = batch(A, next);
      fetchResourcesFn.mockResolvedValueOnce(initial);
      await loadResourceList(cache, filter);
      const before = cache.getQueryData(options.queryKey);
      const response = deferred<ReturnType<typeof batch>>();
      fetchResourcesFn.mockReturnValueOnce(response.promise);
      const continuation = fetchNextResourcePage(cache, filter);
      fetchResourcesFn.mockResolvedValueOnce(nextCursor === next ? initial : batch(A, nextCursor));
      // Native refetch cancels an in-flight continuation, even if its transport resolves later.
      await cache.refetchQueries({ queryKey: options.queryKey });
      if (nextCursor === next) {
        expect(cache.getQueryData(options.queryKey)).toBe(before);
      }
      response.resolve(batch(A));
      await continuation;
      const result = cache.getQueryData(options.queryKey)!;
      expect(result.pages).toHaveLength(1);
      expect(result.pages[0].resources[0].createdAt).toEqual(new Date(nextCursor.before));
    }
  );

  it('deduplicates simultaneous load-more calls and keeps failures retryable', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A, next));
    await loadResourceList(cache, filter);
    fetchResourcesFn.mockResolvedValueOnce({
      ok: false,
      error: { message: 'offline' },
      resources: []
    });
    const failed = await fetchNextResourcePage(cache, filter);
    expect(failed.isFetchNextPageError).toBe(true);
    expect(failed.error?.message).toBe('offline');
    expect(cache.getQueryData(options.queryKey)!.pages).toHaveLength(1);
    fetchResourcesFn.mockResolvedValueOnce(batch(A));
    await Promise.all([fetchNextResourcePage(cache, filter), fetchNextResourcePage(cache, filter)]);
    expect(fetchResourcesFn).toHaveBeenCalledTimes(3);
    expect(cache.getQueryData(options.queryKey)!.pages).toHaveLength(2);
    await fetchNextResourcePage(cache, filter);
    expect(fetchResourcesFn).toHaveBeenCalledTimes(3);
  });

  it('keeps different filters isolated when an old continuation completes', async () => {
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A, next));
    await loadResourceList(cache, filter);
    const response = deferred<ReturnType<typeof batch>>();
    fetchResourcesFn.mockReturnValueOnce(response.promise);
    const old = fetchNextResourcePage(cache, filter);
    const otherFilter = { ...filter, search: 'other' };
    fetchResourcesFn.mockResolvedValueOnce(batch(B));
    await loadResourceList(cache, otherFilter);
    response.resolve(batch(A));
    await old;
    expect(cache.getQueryData(resourcesListQueryOptions(otherFilter).queryKey)!.pages).toHaveLength(
      1
    );
  });

  it('refreshes only active stale lists after a visible successful version poll', async () => {
    vi.stubGlobal('document', { visibilityState: 'visible' });
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A));
    await loadResourceList(cache, filter);
    const observer = new InfiniteQueryObserver(cache, options);
    const unsubscribe = observer.subscribe(() => {});
    await cache.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
    fetchResourcesFn.mockResolvedValueOnce(batch(B));
    fetchTimestampFn.mockResolvedValue({ ok: true, timestamp: new Date(B) });
    await cache.query(timestampQueryOptions());
    await vi.waitFor(() =>
      expect(cache.getQueryData(options.queryKey)!.pages[0].timestamp).toEqual(new Date(B))
    );
    expect(fetchResourcesFn).toHaveBeenCalledTimes(2);
    await cache.query({ ...timestampQueryOptions(), staleTime: 0 });
    expect(fetchResourcesFn).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it.each(['focus', 'reconnect', 'poll'])(
    'keeps expanded stale lists in place on %s',
    async (trigger) => {
      vi.stubGlobal('document', { visibilityState: 'visible' });
      const cache = client();
      fetchResourcesFn.mockResolvedValueOnce(batch(A, next)).mockResolvedValueOnce(batch(A));
      await loadResourceList(cache, filter);
      await fetchNextResourcePage(cache, filter);
      const observer = new InfiniteQueryObserver(cache, options);
      const unsubscribe = observer.subscribe(() => {});
      const expanded = cache.getQueryData(options.queryKey)!;
      cache.setQueryData(options.queryKey, expanded, { updatedAt: 1 });
      cache.mount();
      try {
        if (trigger === 'focus') {
          focusManager.setFocused(false);
          focusManager.setFocused(true);
        } else if (trigger === 'reconnect') {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        } else {
          fetchTimestampFn.mockResolvedValueOnce({ ok: true, timestamp: new Date(B) });
          await cache.query(timestampQueryOptions());
        }
        await Promise.resolve();
        expect(fetchResourcesFn).toHaveBeenCalledTimes(2);
        expect(cache.getQueryData(options.queryKey)?.pages).toHaveLength(2);
      } finally {
        unsubscribe();
        cache.unmount();
        focusManager.setFocused(undefined);
        onlineManager.setOnline(true);
      }
    }
  );

  it('does not refresh a hidden stale list when a status response arrives', async () => {
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    const cache = client();
    fetchResourcesFn.mockResolvedValueOnce(batch(A));
    await loadResourceList(cache, filter);
    const observer = new InfiniteQueryObserver(cache, options);
    const unsubscribe = observer.subscribe(() => {});
    await cache.invalidateQueries({ queryKey: options.queryKey, refetchType: 'none' });
    fetchTimestampFn.mockResolvedValueOnce({ ok: true, timestamp: new Date(B) });
    await cache.query(timestampQueryOptions());
    expect(fetchResourcesFn).toHaveBeenCalledOnce();
    unsubscribe();
  });
});
