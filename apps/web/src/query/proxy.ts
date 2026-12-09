import { createServerFn } from '@tanstack/react-start';

import { APP_HOST, FEED_HOST, WEB_SERVER_URL } from '~build/env';

import {
  type Collection,
  AnimeGardenError,
  type FetchOptions,
  type FetchResourcesOptions,
  type ProviderType,
  fetchCollection as rawFetchCollection,
  fetchResourceDetail as rawFetchResourceDetail,
  fetchResources as rawFetchResources,
  fetchStatus as rawFetchStatus,
  generateCollection as rawGenerateCollection,
  toClientFailure
} from '@animegarden/client';

import { serializeError } from '~/utils/error';
import { ResponseCacheControl, setCacheControl, setErrorResponse } from '~/utils/response';

import type { ResourcesQueryInput, ResourcesQueryRequest } from './animegarden';

import { isDetailHidden } from './detail';
import { resolveSubjectsByName } from './subject.server';

const ofetch = async (url: string | RequestInfo, init?: RequestInit) => {
  if (import.meta.env.DEV && import.meta.env.SSR && import.meta.env.HTTPS_PROXY) {
    const { ProxyAgent } = await import('undici');
    return fetch(url, {
      ...init,
      referrer: `https://${APP_HOST}/`,
      // @ts-ignore undici's dispatcher is not in the DOM fetch type.
      dispatcher: new ProxyAgent(import.meta.env.HTTPS_PROXY)
    });
  }

  return fetch(url, init);
};

const transientAPIErrorStatuses = new Set([502, 503, 504]);
const deepPaginationMessage = 'Resources pagination is too deep.';

function getProxyFetchOptions(timeout?: number, internal = false): FetchOptions {
  return {
    fetch: internal
      ? (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input.url);
          url.searchParams.set('internal', 'true');

          return withTransientAPIErrorRetry(
            typeof input === 'string' ? url.href : new Request(url, input),
            init
          );
        }
      : withTransientAPIErrorRetry,
    baseURL: import.meta.env.SSR && WEB_SERVER_URL ? WEB_SERVER_URL : `https://${FEED_HOST}/`,
    retry: 0,
    timeout
  };
}

async function withTransientAPIErrorRetry(url: string | RequestInfo, init?: RequestInit) {
  const response = await ofetch(url, init);
  const method = init?.method?.toUpperCase() ?? 'GET';

  if (
    init?.signal?.aborted ||
    (method !== 'GET' && method !== 'HEAD') ||
    !transientAPIErrorStatuses.has(response.status)
  ) {
    return response;
  }

  console.warn('[API]', 'retry transient response', response.status, url.toString());
  return ofetch(url, init);
}

let lastTimestamp!: Date;

function setTimestamp<T extends { timestamp?: Date } | undefined>(resp: T) {
  if (resp?.timestamp) {
    lastTimestamp = resp.timestamp;
  } else if (resp) {
    resp.timestamp = lastTimestamp;
  }

  return resp;
}

async function normalizeResourceDescription(description: string) {
  const { normalizeDescription } = await import('@animegarden/scraper');
  return normalizeDescription(description);
}

function normalizeResourcesError(error: unknown) {
  if (
    error instanceof AnimeGardenError &&
    typeof error.body === 'object' &&
    error.body !== null &&
    'message' in error.body &&
    typeof error.body.message === 'string' &&
    error.body.message.includes(deepPaginationMessage)
  ) {
    return new Error(error.body.message);
  }

  return error;
}

async function resolveResourcesFilter(filter: ResourcesQueryInput) {
  const { subject, subjects, ...rest } = filter;
  const subjectIds: number[] = [];
  const names: string[] = [];

  for (const value of [subject, ...(subjects ?? [])]) {
    if (value === undefined) continue;
    if (typeof value === 'number') {
      subjectIds.push(value);
    } else {
      names.push(value);
    }
  }

  const resolvedSubjects = names.length > 0 ? await resolveSubjectsByName(names) : [];
  const resolvedIds = [
    ...new Set([...subjectIds, ...resolvedSubjects.map((subject) => subject.id)])
  ];

  return {
    ...rest,
    subjects: resolvedIds.length > 0 ? resolvedIds : undefined // Unknown subject names are intentionally dropped; the returned filter should not echo them.
  } as FetchResourcesOptions;
}

export const fetchTimestampFn = createServerFn({ method: 'GET' }).handler(async () => {
  try {
    const resp = await rawFetchStatus({
      ...getProxyFetchOptions(10 * 1000),
      signal: AbortSignal.timeout(10 * 1000)
    });

    if (resp.ok) {
      setTimestamp(resp);
      await setCacheControl(ResponseCacheControl.List);

      return {
        ok: true,
        timestamp: resp.timestamp
      };
    }

    console.error('fetchTimestamp', resp.error);
    await setErrorResponse();
    return {
      ...resp,
      error: serializeError(resp.error),
      timestamp: lastTimestamp
    };
  } catch (error) {
    console.error('fetchTimestamp', error);
  }

  await setErrorResponse();

  return {
    ok: false,
    code: 'INVALID_RESPONSE' as const,
    error: serializeError(new Error('Failed fetching timestamp')),
    timestamp: lastTimestamp
  };
});

export const fetchResourcesFn = createServerFn({ method: 'GET' })
  .validator((input?: ResourcesQueryRequest) => ({
    filter: input?.filter ?? {},
    timeout: input?.timeout
  }))
  .handler(async ({ data: { filter, timeout } }) => {
    try {
      const resolvedFilter = await resolveResourcesFilter(filter);
      const resp = await rawFetchResources({
        ...resolvedFilter,
        ...getProxyFetchOptions(timeout ?? 30_000, true),
        tracker: true,
        metadata: true
      });

      if (resp.ok) {
        setTimestamp(resp);
        await setCacheControl(ResponseCacheControl.List);
        return { ...resp, error: undefined };
      }

      setTimestamp(resp);
      await setErrorResponse();
      return {
        ...resp,
        error: serializeError(normalizeResourcesError(resp.error))
      };
    } catch (error) {
      console.error('[API]', 'fetchResources', filter, error);
      await setErrorResponse();

      return {
        ok: false,
        code: 'INVALID_RESPONSE' as const,
        resources: [],
        pagination: undefined,
        filter: undefined,
        timestamp: lastTimestamp,
        error: serializeError(normalizeResourcesError(error))
      };
    }
  });

export const fetchResourceDetailFn = createServerFn({ method: 'GET' })
  .validator((input: { provider: string; providerId: string }) => input)
  .handler(async ({ data }) => {
    const { provider, providerId } = data;

    try {
      const result = await rawFetchResourceDetail(
        provider as ProviderType,
        providerId,
        getProxyFetchOptions(30_000, true)
      );
      const resp =
        result.ok && isDetailHidden(result.resource)
          ? toClientFailure(new AnimeGardenError('Resource not found', { code: 'NOT_FOUND' }))
          : result;

      if (resp.ok) {
        setTimestamp(resp);
        await setCacheControl(ResponseCacheControl.Detail);
        const description = resp.detail?.description
          ? await normalizeResourceDescription(resp.detail.description)
          : undefined;

        return {
          ...resp,
          description
        };
      }

      if (resp.code === 'NOT_FOUND') {
        await setErrorResponse(404);
      } else {
        await setErrorResponse();
      }

      return {
        ...resp,
        error: serializeError(resp.error),
        resource: undefined,
        detail: undefined,
        timestamp: lastTimestamp,
        description: undefined
      };
    } catch (error) {
      console.error('[API]', 'fetchResourceDetail', provider, providerId, error);
      await setErrorResponse();

      return {
        ok: false,
        code: 'INVALID_RESPONSE' as const,
        error: serializeError(normalizeResourcesError(error)),
        resource: undefined,
        detail: undefined,
        timestamp: lastTimestamp,
        description: undefined
      };
    }
  });

export const fetchCollectionFn = createServerFn({ method: 'GET' })
  .validator((hash: string) => hash)
  .handler(async ({ data: hash }) => {
    try {
      const resp = await rawFetchCollection(hash, getProxyFetchOptions(30_000, true));

      if (resp.ok) {
        setTimestamp(resp);
        await setCacheControl(ResponseCacheControl.List);
        return resp;
      }

      await setErrorResponse(resp.code === 'NOT_FOUND' ? 404 : 502);
      return { ...resp, error: serializeError(resp.error) };
    } catch (error) {
      console.error('[API]', 'fetchCollection', hash, error);

      await setErrorResponse();
      return {
        ok: false as const,
        code: 'INVALID_RESPONSE' as const,
        error: serializeError(normalizeResourcesError(error))
      };
    }
  });

export const generateCollectionFn = createServerFn({ method: 'POST' })
  .validator((collection: Collection<true>) => collection)
  .handler(async ({ data: collection }) => {
    try {
      const resp = await rawGenerateCollection(collection, getProxyFetchOptions());
      return resp.ok ? resp : { ...resp, error: serializeError(resp.error) };
    } catch (error) {
      console.error('[API]', 'generateCollection', collection, error);

      return {
        ok: false as const,
        code: 'INVALID_RESPONSE' as const,
        error: serializeError(normalizeResourcesError(error))
      };
    }
  });
