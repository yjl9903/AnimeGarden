import type {
  Resource,
  FetchResourcesOptions,
  ResolvedFilterOptions,
  PaginationResult
} from '../types';

import {
  type ClientFailure,
  type ClientSuccess,
  AnimeGardenError,
  toClientFailure
} from '../error';
import { stringifyURLSearch } from '../resolver';
import { MaxRequestPageSize } from '../constants';

import {
  isPaginationPayload,
  normalizeResolvedFilterPayload,
  normalizeResourcePayload
} from './validation';
import { fetchAPI } from './base';

export type { PaginationResult } from '../types';

export interface ResourcesData<T extends FetchResourcesOptions> {
  resources: Resource<T>[];
  pagination: PaginationResult;
  filter: ResolvedFilterOptions;
  timestamp: Date;
}

export type FetchResourcesResult<T extends FetchResourcesOptions> =
  | ClientSuccess<ResourcesData<T>>
  | (ClientFailure & {
      resources: Resource<T>[];
      pagination: PaginationResult | undefined;
      filter: ResolvedFilterOptions | undefined;
      timestamp: Date | undefined;
    });

/**
 * Fetch one page, or accumulate matching resources using inclusive time windows for count queries.
 */
export async function fetchResources<T extends FetchResourcesOptions = FetchResourcesOptions>(
  options: T = {} as T
): Promise<FetchResourcesResult<T>> {
  const params = stringifyURLSearch(options);
  const { count } = options;
  let page = options.page ?? 1;
  params.set('page', String(page));
  if (options.tracker) params.set('tracker', 'true');
  if (options.metadata) params.set('metadata', 'true');
  if (count != null && options.pageSize === undefined) {
    params.set('pageSize', String(MaxRequestPageSize));
  }

  const seen = new Set<string>();
  const resources: Resource<T>[] = [];
  let first: ResourcesData<T> | undefined;

  while (true) {
    let batch: ResourcesData<T>;
    try {
      batch = await fetchPage(params, options);
      const before = Number(params.get('before'));
      if (first && batch.resources.some((r) => r.createdAt.getTime() > before)) {
        throw AnimeGardenError.fromInvalidResponse('Upstream ignored the resource cursor', batch);
      }
    } catch (error) {
      return {
        ...toClientFailure(error),
        resources,
        pagination: first?.pagination,
        filter: first?.filter,
        timestamp: first?.timestamp
      };
    }

    first ??= batch;
    first.pagination.complete = batch.pagination.complete || !batch.resources.length;
    if (!batch.resources.length || count === 0 || Number.isNaN(count)) break;

    // The API includes the boundary, so a continuation can repeat resources.
    const delta: Resource<T>[] = [];
    for (const row of batch.resources) {
      if (seen.has(row.href)) continue;
      seen.add(row.href);
      delta.push(row);
    }
    if (delta.length) {
      resources.push(...delta);
      if (count != null) first.pagination.page = page;
      await options.progress?.(delta, {
        page,
        url: params.toString(),
        searchParams: new URLSearchParams(params)
      });
      page++;
    }
    if (count == null || batch.pagination.complete) break;
    if (count > 0 && resources.length >= count) break;

    // Widen a window filled by a single timestamp before stepping past that millisecond.
    const oldest = batch.resources.at(-1)!.createdAt.getTime();
    const tied = batch.resources[0]!.createdAt.getTime() === oldest;
    const full = batch.pagination.pageSize === MaxRequestPageSize;
    params.delete('page');
    params.set('before', String(tied && full ? oldest - 1 : oldest));
    params.set('pageSize', String(tied && !full ? MaxRequestPageSize : first.pagination.pageSize));
  }

  resources.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return { ok: true, ...first, resources };
}

async function fetchPage<T extends FetchResourcesOptions = FetchResourcesOptions>(
  searchParams: URLSearchParams,
  options: T
): Promise<ResourcesData<T>> {
  const r = await fetchAPI<any>('resources?' + searchParams.toString(), undefined, options);
  if (
    r &&
    typeof r === 'object' &&
    !Array.isArray(r) &&
    r.timestamp instanceof Date &&
    Array.isArray(r.resources) &&
    r.resources.every(normalizeResourcePayload) &&
    isPaginationPayload(r.pagination) &&
    normalizeResolvedFilterPayload(r.filter)
  ) {
    return {
      resources: r.resources as Resource<T>[],
      pagination: r.pagination,
      filter: r.filter,
      timestamp: r.timestamp
    };
  } else {
    throw AnimeGardenError.fromInvalidResponse(
      `Invalid response /resources?${searchParams.toString()}`,
      r
    );
  }
}
