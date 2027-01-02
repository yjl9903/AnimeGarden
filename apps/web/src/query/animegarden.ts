import {
  infiniteQueryOptions,
  mutationOptions,
  queryOptions,
  useSuspenseInfiniteQuery,
  type InfiniteData,
  type QueryClient
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';

import {
  DefaultPageSize,
  stringifyURLSearch,
  type Collection,
  type FilterOptions,
  type PaginationOptions,
  type PresetOptions
} from '@animegarden/client';

import { serializeError } from '~/utils/error';
import { ResponseStaleTime } from '~/utils/response';
import { track, type TrackPayload } from '~/utils/umami';

import * as backend from './proxy';

// MARK: Types

/** Inclusive createdAt boundary plus resources already fetched at that instant. */
type ResourceCursor = { before: number; ids: number[] };

/** Preserve the SDK's mutually exclusive singular and plural filter options. */
type WithSubjectNames<T> = T extends unknown ? Omit<T, 'subject' | 'subjects'> : never;

/** Existing proxy filters allow Subject names as well as IDs. */
type ResourceFilter = WithSubjectNames<FilterOptions> &
  PresetOptions & {
    subject?: number | string;
    subjects?: Array<number | string>;
  };

/** Preserve the existing server function contract for proxy and Markdown callers. */
export type ResourcesQueryInput = ResourceFilter & PaginationOptions;

/** Static previews can request different row counts for the same filters. */
export type ResourcePreviewInput = ResourceFilter & { limit?: number };

/** Server-function request envelope separating resource input from the transport timeout. */
export type ResourcesQueryRequest = {
  filter?: ResourcesQueryInput;
  /** Request timeout in milliseconds. */
  timeout?: number;
};

/** Transport options shared by resource queries; not part of their cache identity. */
type ResourcesQueryOptions = { timeout?: number };

/** Resource batch returned by the proxy, including unsuccessful response payloads. */
type ResourceResponse = Awaited<ReturnType<typeof backend.fetchResourcesFn>>;

// MARK: Provider status

/** Keep provider status scoped to the current router, including during SSR. */
export const timestampQueryKey = ['api', 'timestamp'] as const;

type TimestampResponse = Awaited<ReturnType<typeof backend.fetchTimestampFn>>;

/** Avoid collapsing a scrolled list on a timer, tab focus or network recovery. */
function canRefreshList(state: { data: unknown; isInvalidated: boolean }) {
  const data = state.data as ResourcePages | undefined;
  return state.isInvalidated || !data || data.pages.length <= 1;
}

/**
 * Builds the nonblocking version query; the root layout owns its polling interval.
 * Successful responses also revalidate idle, active resource queries that are stale or invalidated
 * while the document is visible. Resource queries never wait for this side channel.
 */
export function timestampQueryOptions() {
  return queryOptions({
    queryKey: timestampQueryKey,
    queryFn: async ({ client, signal }) => {
      const response = await backend.fetchTimestampFn({ signal });

      const data =
        typeof response?.ok === 'boolean'
          ? response
          : {
              ok: false,
              code: 'INVALID_RESPONSE' as const,
              timestamp: undefined,
              error: serializeError(new Error('Invalid response from fetchTimestampFn'))
            };

      if (data.ok) {
        // Do not interrupt an in-flight query or reset fresh lists just because the version advanced.
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          void client
            .refetchQueries(
              {
                type: 'active',
                predicate: (query) =>
                  query.queryKey[0] === 'api' &&
                  query.queryKey[1] === 'resources' &&
                  query.state.fetchStatus === 'idle' &&
                  (query.queryKey[2] !== 'infinite' || canRefreshList(query.state)) &&
                  (query.state.isInvalidated ||
                    Date.now() - query.state.dataUpdatedAt >= ResponseStaleTime.List)
              },
              { cancelRefetch: false }
            )
            .catch(() => {});
        }
      }

      const previous = client.getQueryData<TimestampResponse>(timestampQueryKey);
      if (!data.ok && previous?.timestamp) {
        throw new Error(data.error?.message ?? 'Failed fetching timestamp');
      }
      return data;
    },
    // A cached status response must not roll back the displayed provider timestamp.
    structuralSharing: (previous, next) => {
      const current = previous as TimestampResponse | undefined;
      const incoming = next as TimestampResponse;
      return current?.timestamp && incoming.timestamp && current.timestamp > incoming.timestamp
        ? current
        : incoming;
    },
    gcTime: Infinity,
    staleTime: ResponseStaleTime.List,
    retry: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true
  });
}

// MARK: Resource queries

/** The API includes the boundary time. Carry only IDs already fetched at that instant. */
function nextResourceCursor(
  data: ResourceResponse,
  previous?: ResourceCursor
): ResourceCursor | undefined {
  if (!data.ok || data.pagination.complete) return;
  const last = data.resources.at(-1);
  // The API cannot seek by ID if an entire window shares a timestamp.
  if (!last) return previous && { before: previous.before - 1, ids: [] };

  const before = last.createdAt.getTime();
  const ids = previous?.before === before ? [...previous.ids] : [];
  for (const row of data.resources) {
    if (row.createdAt.getTime() === before) ids.push(row.id);
  }
  return { before, ids };
}

/** Fetch one API window. Only static previews truncate it before caching. */
async function readResourceWindow(
  filter: ResourceFilter,
  limit: number | undefined,
  cursor: ResourceCursor | undefined,
  timeout: number | undefined,
  signal: AbortSignal
): Promise<ResourceResponse> {
  const request = cursor ? { ...filter, before: new Date(cursor.before) } : filter;
  const data = await backend.fetchResourcesFn({ data: { filter: request, timeout }, signal });

  // Start can resolve without a result when a proxy returns plain JSON.
  if (
    typeof data?.ok !== 'boolean' ||
    !Array.isArray(data.resources) ||
    (data.ok && typeof data.pagination?.complete !== 'boolean')
  ) {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      resources: [],
      pagination: undefined,
      filter: undefined,
      timestamp: undefined,
      error: serializeError(new Error('Invalid response from fetchResourcesFn'))
    };
  }
  if (!data.ok) return data;

  const rows = data.resources;
  if (cursor && rows.some((row) => row.createdAt.getTime() > cursor.before)) {
    throw new Error('Upstream ignored the resource cursor.');
  }
  const seen = cursor && new Set(cursor.ids);
  const available = seen ? rows.filter((row) => !seen.has(row.id)) : rows;
  // A complete upstream response can still contain more rows than this UI batch.
  const complete =
    !rows.length ||
    (data.pagination.complete && (limit === undefined || available.length <= limit));
  return {
    ...data,
    resources: limit === undefined ? available : available.slice(0, limit),
    pagination: { ...data.pagination, complete }
  };
}

/**
 * Builds a single-batch query for previews and static resource displays.
 * Initial failures remain response payloads; refresh failures throw to retain successful cached
 * data. The legacy list timestamp is the request time, not a provider version.
 */
export function resourcesQueryOptions(
  filter: ResourcePreviewInput = {},
  options: ResourcesQueryOptions = {}
) {
  const queryKey = ['api', 'resources', 'single', filter] as const;

  return queryOptions({
    queryKey,
    queryFn: async ({ client, signal }) => {
      const { limit = DefaultPageSize, ...request } = filter;
      let data = await readResourceWindow(request, limit, undefined, options.timeout, signal);
      // Static overviews (Subject and large embeds) can span multiple API windows.
      if (data.ok && limit > DefaultPageSize) {
        let cursor = nextResourceCursor(data);
        while (cursor && data.resources.length < limit) {
          const more = await readResourceWindow(
            data.filter,
            limit - data.resources.length,
            cursor,
            options.timeout,
            signal
          );
          if (!more.ok) {
            data = more;
            break;
          }
          data.resources.push(...more.resources);
          data.pagination = more.pagination;
          cursor = nextResourceCursor(more, cursor);
        }
      }
      if (!data.ok && client.getQueryData<ResourceResponse>(queryKey)?.ok) {
        throw new Error(data.error?.message ?? 'Failed to load resources.');
      }
      return data;
    },
    retry: false,
    staleTime: ResponseStaleTime.List
  });
}

/** Let navigation reuse a successful preview if refreshing that same filter and limit fails. */
export async function loadResourcePreview(
  client: QueryClient,
  filter: ResourcePreviewInput,
  options?: ResourcesQueryOptions
) {
  const query = resourcesQueryOptions(filter, options);
  try {
    return await client.query(query);
  } catch (error) {
    // Reading the cache preserves the refresh error and the original freshness timestamp.
    const cached = client.getQueryData(query.queryKey);
    if (cached?.ok) return cached;
    throw error;
  }
}

// MARK: Resource lists

/** All infinite lists use the same display size, independent of URL and cache identity. */
const resourceBatchSize = 30;

/** A display batch retains the rest of its API window and the cursor after that whole window. */
type ResourceBatch = ResourceResponse & {
  buffered?: ResourceResponse['resources'];
  nextCursor?: ResourceCursor;
};

/** An undefined page parameter always requests the latest first batch. */
export type ResourcePages = InfiniteData<ResourceBatch>;

/** Serve complete local batches and the final short tail without another API call. */
function nextResourceBatch(page: ResourceBatch): ResourceCursor | 'buffer' | undefined {
  if (!page?.ok) return;
  if (page.buffered?.length && (page.buffered.length >= resourceBatchSize || !page.nextCursor)) {
    return 'buffer';
  }
  return page.nextCursor;
}

type AppendSource = TrackPayload<'resources.list.append'>['source'];

/**
 * Exposes native infinite-query state to the scroll sentinel.
 * Repeated scroll callbacks reuse the in-flight request instead of cancelling a refresh or continuation.
 */
export function useResourceList(filter: ResourceFilter) {
  const query = useSuspenseInfiniteQuery(resourcesListQueryOptions(filter));
  const { fetchNextPage, refetch, isRefetchError } = query;
  const data = useMemo(() => flattenResourcePages(query.data), [query.data]);
  const pending = useRef<{ source: AppendSource; previous: ResourcePages } | null>(null);
  const loadMore = useCallback(
    (source: AppendSource) => {
      // Retrying a failed refresh replaces the first batch and never counts as an append.
      if (isRefetchError) return refetch({ cancelRefetch: false });
      pending.current = { source, previous: query.data };
      return fetchNextPage({ cancelRefetch: false });
    },
    // Re-arm the observer even if React batches a very fast request into one render.
    [fetchNextPage, refetch, isRefetchError, filter, query.data]
  );

  // Only count a continuation committed to this list, once per shared request.
  useEffect(() => {
    const request = pending.current;
    if (!request || query.isFetching) return;
    pending.current = null;
    const { pages } = query.data;
    const previous = request.previous.pages;
    const count = pages.at(-1)?.resources.length;
    if (query.error || pages[0] !== previous[0] || pages.length !== previous.length + 1 || !count) {
      return;
    }

    // Exclude pagination state and empty windows skipped at a tied timestamp.
    const search = stringifyURLSearch({ ...data.filter, before: undefined }).toString();
    track('resources.list.append', {
      source: request.source,
      search: search ? `?${search}` : '',
      batch: String(pages.filter((page) => page.resources.length > 0).length),
      count: String(count),
      total: String(data.resources.length)
    });
  }, [query.data, query.error, query.isFetching, data]);

  return {
    data,
    error: query.error ?? undefined,
    isLoadingMore: query.isFetching,
    loadMore
  };
}

/**
 * Loads a list for navigation using its normal freshness policy.
 * Failed refreshes may still complete navigation with successful cached pages; Query retains the error.
 */
export async function loadResourceList(client: QueryClient, filter: ResourceFilter) {
  const options = resourcesListQueryOptions(filter);
  try {
    return await client.infiniteQuery(options);
  } catch (error) {
    // Read the current cache without clearing the refresh error or marking stale data as fresh.
    const cached = client.getQueryData(options.queryKey);
    if (cached?.pages[0]?.ok) return cached;
    throw error;
  }
}

/**
 * Uses one infinite-query cache for the whole list, including continuation batches.
 * `pages: 1` controls first-batch refreshes, not how many batches scrolling can retain.
 * Keep it in the shared options so loaders, observers and background refetches use the same policy.
 */
export function resourcesListQueryOptions(
  filter: ResourceFilter = {},
  options: ResourcesQueryOptions = {}
) {
  const queryKey = ['api', 'resources', 'infinite', filter] as const;
  return {
    ...infiniteQueryOptions({
      queryKey,
      refetchOnWindowFocus: (query) => canRefreshList(query.state),
      refetchOnReconnect: (query) => canRefreshList(query.state),
      initialPageParam: undefined as ReturnType<typeof nextResourceBatch>,
      getNextPageParam: nextResourceBatch,
      queryFn: async ({ client, signal, pageParam }): Promise<ResourceBatch> => {
        const pages = client.getQueryData<ResourcePages>(queryKey)?.pages;
        const first = pages?.[0];
        // A first-batch refresh must never inherit rows from the previous list.
        const previous = pageParam ? pages?.at(-1) : undefined;
        let rows = previous?.buffered ?? [];
        let data: ResourceResponse;
        let nextCursor: ResourceCursor | undefined;
        if (pageParam === 'buffer') {
          if (!previous?.ok) throw new Error('Missing cached resource batch.');
          data = previous;
          nextCursor = previous.nextCursor;
        } else {
          data = await readResourceWindow(
            pageParam && first?.filter ? first.filter : filter,
            undefined,
            pageParam,
            options.timeout,
            signal
          );
          if (!data.ok) {
            if (pageParam || first?.ok) {
              // Keep the upstream error name for tracking while Query retains the existing pages.
              const error = new Error(data.error?.message ?? 'Failed to load resources.');
              if (data.error?.name) error.name = data.error.name;
              throw error;
            }
            return data;
          }
          // Advance past all fetched rows, including those reserved for later scrolls.
          nextCursor = nextResourceCursor(data, pageParam);
          rows = rows.length ? rows.concat(data.resources) : data.resources;
        }

        const buffered = rows.slice(resourceBatchSize);
        return {
          ...data,
          resources: rows.slice(0, resourceBatchSize),
          buffered,
          nextCursor,
          pagination: { ...data.pagination, complete: !buffered.length && !nextCursor }
        };
      },
      retry: false,
      staleTime: ResponseStaleTime.List
    }),
    pages: 1
  };
}

/** Continuations only append successful batches and never replace the original user filter. */
export function flattenResourcePages(data: ResourcePages) {
  if (!data.pages[0]) {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      resources: [],
      pagination: undefined,
      filter: undefined,
      timestamp: undefined,
      error: serializeError(new Error('Missing cached resource batch.'))
    } satisfies ResourceResponse;
  }

  const { buffered: _buffered, nextCursor: _cursor, ...first } = data.pages[0];
  return {
    ...first,
    resources: data.pages.flatMap((page) => page.resources),
    pagination: data.pages.at(-1)!.pagination
  };
}

// MARK: Resource details

/** Builds a provider-scoped resource detail query using the detail freshness policy. */
export function resourceDetailQueryOptions(provider: string, providerId: string) {
  return queryOptions({
    queryKey: ['api', 'detail', provider, providerId] as const,
    queryFn: async ({ signal }) => {
      const data = await backend.fetchResourceDetailFn({ data: { provider, providerId }, signal });
      // Leave missing results retryable and preserve explicit NOT_FOUND responses.
      if (typeof data?.ok !== 'boolean' || (data.ok && !data.resource)) {
        throw new Error('Invalid response from fetchResourceDetailFn');
      }
      return data;
    },
    staleTime: ResponseStaleTime.Detail
  });
}

// MARK: Collections

/** Loads the saved collection with its per-filter previews. */
export function collectionQueryOptions(hash: string) {
  return queryOptions({
    queryKey: ['api', 'collection', hash] as const,
    queryFn: async ({ signal }) => {
      const data = await backend.fetchCollectionFn({ data: hash, signal });
      if (
        typeof data?.ok !== 'boolean' ||
        (data.ok &&
          (!Array.isArray(data.filters) ||
            !Array.isArray(data.results) ||
            data.results.length > data.filters.length))
      ) {
        throw new Error('Invalid response from fetchCollectionFn');
      }
      return data;
    },
    staleTime: ResponseStaleTime.List
  });
}

/** Creates a collection without populating or invalidating the collection query cache. */
export function generateCollectionMutationOptions() {
  return mutationOptions({
    mutationKey: ['api', 'collection'] as const,
    mutationFn: async (collection: Collection<true>) => {
      const data = await backend.generateCollectionFn({ data: collection });
      // The sidebar only persists a hash and builds a share link on success.
      if (
        typeof data?.ok !== 'boolean' ||
        (data.ok && (typeof data.hash !== 'string' || !data.hash.trim()))
      ) {
        return {
          ok: false,
          code: 'INVALID_RESPONSE',
          error: serializeError(new Error('Invalid response from generateCollectionFn'))
        } as const;
      }
      return data;
    }
  });
}
