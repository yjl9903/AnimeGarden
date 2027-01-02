import { describe, expect, it, vi } from 'vitest';

import { fetchAPI } from '../src/api/base';
import { AnimeGardenError } from '../src/error';
import { fetchResources } from '../src/api/resources';
import { makeResourcesFilter } from '../src/filter';
import type { Resource } from '../src/types';

function createResource(id: number) {
  return {
    id,
    provider: 'dmhy',
    providerId: String(id),
    title: `Resource ${id}`,
    href: `https://example.com/${id}`,
    type: '动画',
    magnet: `magnet:?xt=urn:btih:${id}`,
    tracker: undefined,
    size: 1024,
    publisher: {
      id: 1,
      name: 'publisher'
    },
    createdAt: '2026-05-08T00:00:00.000Z',
    fetchedAt: '2026-05-08T00:00:00.000Z'
  };
}

function createResourcesResponse(resources: Array<ReturnType<typeof createResource>>) {
  return {
    resources,
    pagination: {
      page: 1,
      pageSize: resources.length,
      complete: false
    },
    filter: {},
    timestamp: '2026-05-08T00:00:00.000Z'
  };
}

const newest = Date.parse('2026-05-08T00:00:00.000Z');

/** Model the production offset cap and inclusive, newest-first time filtering. */
function createPaginatedFetchMock(total = 150, ties = 1) {
  const rows = Array.from({ length: total }, (_, i) => ({
    ...createResource(i + 1),
    createdAt: new Date(newest - Math.floor(i / ties)).toISOString()
  }));
  return vi.fn(async (input: unknown) => {
    const params = new URL(String(input)).searchParams;
    const page = Number(params.get('page') ?? 1);
    const pageSize = Number(params.get('pageSize') ?? 100);
    if (page * pageSize > 1000) return new Response(null, { status: 400 });
    const before = Number(params.get('before') ?? Infinity);
    const after = Number(params.get('after') ?? -Infinity);
    const matches = rows.filter((row) => {
      const time = Date.parse(row.createdAt);
      return time <= before && time >= after;
    });
    return Response.json({
      resources: matches.slice((page - 1) * pageSize, page * pageSize),
      pagination: { page, pageSize, complete: matches.length <= page * pageSize },
      filter: params.has('before') ? { before: new Date(before) } : {},
      timestamp: new Date(newest)
    });
  });
}

describe('fetchResources', () => {
  it('returns ok false when the first page request fails', async () => {
    const fetch = vi.fn(async () => {
      return new Response(JSON.stringify({ status: 'ERROR' }), {
        status: 500,
        statusText: 'Internal Server Error'
      });
    });

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      retry: 0
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.code).toBe('SERVER_ERROR');
    expect(result.resources).toEqual([]);
    expect(result.error).toBeInstanceOf(AnimeGardenError);
    expect(result.error?.status).toBe(500);
    expect(result.error?.body).toEqual({ status: 'ERROR' });
    expect(result.error?.cause).toBeUndefined();
    expect(result.error?.message).toContain('500 Internal Server Error');
  });

  it('keeps partial resources but marks the result failed when a later page fails', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(createResourcesResponse([createResource(1)])), {
          headers: {
            'content-type': 'application/json'
          }
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'ERROR' }), {
          status: 503,
          statusText: 'Service Unavailable'
        })
      );

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      count: 2,
      pageSize: 1,
      retry: 0
    });

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('Expected failure');
    expect(result.code).toBe('SERVER_ERROR');
    expect(result.resources).toHaveLength(1);
    expect(result.error).toBeInstanceOf(AnimeGardenError);
    expect(result.error?.status).toBe(503);
    expect(result.error?.body).toEqual({ status: 'ERROR' });
    expect(result.error?.message).toContain('503 Service Unavailable');
  });

  it('wraps original fetch errors in AnimeGardenError', async () => {
    const original = new TypeError('network failed');

    await expect(
      fetchAPI('resources', undefined, {
        fetch: vi.fn(async () => {
          throw original;
        }),
        baseURL: 'https://example.com/',
        retry: 0
      })
    ).rejects.toMatchObject({
      name: 'AnimeGardenError',
      message: 'network failed',
      cause: original,
      original
    });
  });

  it('does not wait through a rate-limit sleep after aborting', async () => {
    const reason = new DOMException('aborted', 'AbortError');
    const controller = new AbortController();
    controller.abort(reason);

    await expect(
      fetchAPI('resources', undefined, {
        fetch: vi.fn(async () => {
          return new Response(JSON.stringify({ status: 'ERROR' }), {
            status: 429,
            statusText: 'Too Many Requests'
          });
        }),
        baseURL: 'https://example.com/',
        retry: 0,
        signal: controller.signal
      })
    ).rejects.toBe(reason);
  });

  it('returns network failures through the high-level Result', async () => {
    const result = await fetchResources({
      fetch: vi.fn(async () => {
        throw new TypeError('network failed');
      }),
      baseURL: 'https://example.com/'
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'NETWORK_ERROR',
      error: { retryable: true },
      resources: []
    });
  });

  it('returns INVALID_RESPONSE for malformed pagination metadata', async () => {
    const response = createResourcesResponse([createResource(1)]);
    response.pagination.complete = 'no' as unknown as boolean;

    const result = await fetchResources({
      fetch: vi.fn(async () => Response.json(response)),
      baseURL: 'https://example.com/'
    });

    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', resources: [] });
  });

  it('returns INVALID_RESPONSE for invalid serialized filter dates', async () => {
    const response = {
      ...createResourcesResponse([createResource(1)]),
      filter: { after: 'not-a-date' }
    };

    const result = await fetchResources({
      fetch: vi.fn(async () => Response.json(response)),
      baseURL: 'https://example.com/'
    });

    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', resources: [] });
  });

  it.each([
    ['createdAt', null],
    ['createdAt', false],
    ['fetchedAt', true]
  ])('rejects a non-date %s value of %j', async (field, value) => {
    const resource = { ...createResource(1), [field]: value };
    const result = await fetchResources({
      fetch: vi.fn(async () =>
        Response.json(
          createResourcesResponse([resource as unknown as ReturnType<typeof createResource>])
        )
      ),
      baseURL: 'https://example.com/'
    });

    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', resources: [] });
  });

  it('rejects null filter dates instead of preserving them as resolved values', async () => {
    const response = {
      ...createResourcesResponse([createResource(1)]),
      filter: { before: null }
    };
    const result = await fetchResources({
      fetch: vi.fn(async () => Response.json(response)),
      baseURL: 'https://example.com/'
    });

    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', resources: [] });
  });

  it('returns ABORTED before requesting when the signal is already cancelled', async () => {
    const controller = new AbortController();
    controller.abort('cancelled');
    const fetch = vi.fn();

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      signal: controller.signal
    });

    expect(result).toMatchObject({ ok: false, code: 'ABORTED', resources: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not swallow progress callback errors', async () => {
    const callbackError = new Error('progress failed');

    await expect(
      fetchResources({
        fetch: vi.fn(async () => Response.json(createResourcesResponse([createResource(1)]))),
        baseURL: 'https://example.com/',
        progress: () => {
          throw callbackError;
        }
      })
    ).rejects.toBe(callbackError);
  });

  it('fetches all results past the offset cap, keeping ties, filters and progress snapshots', async () => {
    const fetch = createPaginatedFetchMock(2103, 3);
    const pages: URLSearchParams[] = [];
    const ids: number[] = [];
    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      count: -1,
      before: new Date(newest),
      after: new Date(newest - 700),
      provider: 'dmhy',
      metadata: true,
      tracker: true,
      progress(delta, { page, searchParams, url }) {
        expect(page).toBe(pages.length + 1);
        expect(searchParams.toString()).toBe(url);
        pages.push(searchParams);
        ids.push(...delta.map((r) => r.id));
      }
    });

    expect(result).toMatchObject({
      ok: true,
      pagination: { page: 3, pageSize: 1000, complete: true },
      filter: { before: new Date(newest) }
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(ids).toEqual(Array.from({ length: 2103 }, (_, i) => i + 1));
    expect(result.resources.map((r) => r.id)).toEqual(ids);
    expect(pages.map((p) => Number(p.get('before')))).toEqual([newest, newest - 333, newest - 666]);
    for (const params of pages) {
      expect(Object.fromEntries(params)).toMatchObject({
        after: String(newest - 700),
        provider: 'dmhy',
        metadata: 'true',
        tracker: 'true',
        pageSize: '1000'
      });
    }
  });

  it('recovers ties wider than an explicit page without skipping the next millisecond', async () => {
    const fetch = createPaginatedFetchMock(7, 5);
    const deltas: number[][] = [];
    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      pageSize: 2,
      count: -1,
      progress(delta) {
        deltas.push(delta.map((r) => r.id));
      }
    });

    expect(deltas).toEqual([
      [1, 2],
      [3, 4, 5, 6, 7]
    ]);
    expect(result).toMatchObject({
      ok: true,
      pagination: { page: 2, pageSize: 2, complete: true }
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    const params = new URL(String(fetch.mock.calls[1][0])).searchParams;
    expect(params.get('before')).toBe(String(newest));
    expect(params.has('after')).toBe(false);
  });

  it('advances past a full timestamp and only reports batches with new rows', async () => {
    const fetch = createPaginatedFetchMock(1001, 1000);
    const progress = vi.fn();
    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      count: -1,
      progress
    });
    expect(result.resources).toHaveLength(1001);
    expect(result.pagination?.complete).toBe(true);
    expect(progress).toHaveBeenCalledTimes(2);
    expect(new URL(String(fetch.mock.calls[1][0])).searchParams.get('before')).toBe(
      String(newest - 1)
    );
  });

  it('returns metadata for a zero count without reporting resources', async () => {
    const fetch = createPaginatedFetchMock();
    const progress = vi.fn();
    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      count: 0,
      progress
    });
    expect(result).toMatchObject({ ok: true, resources: [], filter: {}, pagination: { page: 1 } });
    expect(progress).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps explicit single-page queries and applies a starting offset only once', async () => {
    const fetch = createPaginatedFetchMock(32);
    const options = { fetch, baseURL: 'https://example.com/', page: 3, pageSize: 10 };
    const one = await fetchResources(options);
    expect(one.resources.map((r) => r.id)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const all = await fetchResources({ ...options, count: -1 });
    expect(all.resources.map((r) => r.id)).toEqual([
      21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32
    ]);
    expect(all.pagination).toEqual({ page: 4, pageSize: 10, complete: true });
  });

  it('fails with partial results if the upstream ignores before', async () => {
    const fetch = vi.fn(async () =>
      Response.json(
        createResourcesResponse([
          createResource(1),
          { ...createResource(2), createdAt: new Date(newest - 1).toISOString() }
        ])
      )
    );
    const result = await fetchResources({ fetch, baseURL: 'https://example.com/', count: -1 });
    expect(result).toMatchObject({ ok: false, code: 'INVALID_RESPONSE', pagination: { page: 1 } });
    expect(result.resources).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('respects an explicit pageSize across multi-page requests', async () => {
    const fetch = createPaginatedFetchMock();

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      pageSize: 30,
      count: 100
    });

    expect(result.ok).toBe(true);
    // Each continuation overlaps one row with the previous window.
    expect(fetch).toHaveBeenCalledTimes(4);
    const pages = fetch.mock.calls.map((call) => new URL(String(call[0])).searchParams);
    expect(pages.map((params) => params.get('page') ?? '1')).toEqual(['1', '1', '1', '1']);
    expect(pages.map((params) => params.get('before'))).toEqual([
      null,
      String(newest - 29),
      String(newest - 58),
      String(newest - 87)
    ]);
    for (const params of pages) {
      expect(params.get('pageSize')).toBe('30');
    }
  });

  it('keeps the returned pagination.pageSize consistent with an explicit request pageSize', async () => {
    const fetch = createPaginatedFetchMock();

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      pageSize: 30,
      count: 100
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected success');
    expect(result.pagination.pageSize).toBe(30);
    expect(result.pagination.page).toBe(4);
  });

  it('requests with MaxRequestPageSize when pageSize is not set in multi-page mode', async () => {
    const fetch = createPaginatedFetchMock();

    const result = await fetchResources({
      fetch,
      baseURL: 'https://example.com/',
      count: 100
    });

    expect(result.ok).toBe(true);
    // The first page of 1000 resources already satisfies count = 100
    expect(fetch).toHaveBeenCalledTimes(1);
    const params = new URL(String(fetch.mock.calls[0][0])).searchParams;
    expect(params.get('pageSize')).toBe('1000');
    if (!result.ok) throw new Error('Expected success');
    expect(result.pagination.pageSize).toBe(1000);
  });
});

describe('makeResourcesFilter', () => {
  const resource: Resource = {
    ...createResource(1),
    title: '[Subs] Show 1080p',
    createdAt: new Date('2026-05-08T00:00:00.000Z'),
    fetchedAt: new Date('2026-05-08T00:00:00.000Z')
  };

  it('treats an empty include array as unrestricted when paired with keywords or exclude', () => {
    expect(makeResourcesFilter({ include: [], keywords: ['1080p'] })(resource)).toBe(true);
    expect(makeResourcesFilter({ include: [], exclude: ['720p'] })(resource)).toBe(true);
    expect(makeResourcesFilter({ include: [], exclude: ['1080p'] })(resource)).toBe(false);
  });

  it('normalizes title terms, ignores blanks and matches SQL metacharacters literally', () => {
    const filter = makeResourcesFilter({
      include: [' ', ' 作品 ', ' OTHER '],
      keywords: [' １０８０Ｐ ', '簡中', ''],
      exclude: [' ', ' 合集 ', '50%']
    });
    expect(filter({ ...resource, title: '作品 1080p 简中 500' })).toBe(true);
    expect(filter({ ...resource, title: 'Other 1080p 简中 50%' })).toBe(false);
    expect(filter({ ...resource, title: 'OVA 1080p 简中' })).toBe(false);
    expect(filter({ ...resource, title: '作品 1080p' })).toBe(false);
    expect(makeResourcesFilter({ include: ['S_ow'] })(resource)).toBe(false);
    expect(makeResourcesFilter({ include: ['  '], exclude: [''] })(resource)).toBe(true);
  });

  it('respects search precedence while refining server results with keywords', () => {
    const filter = makeResourcesFilter({
      search: ['Show'],
      include: ['Other'],
      keywords: ['1080p']
    });
    expect(filter(resource)).toBe(true);
    expect(filter({ ...resource, title: 'Show 720p' })).toBe(false);
  });

  it('keeps unaffiliated releases and applies both bangumi blocklists', () => {
    const filter = makeResourcesFilter({ preset: 'bangumi' });
    expect(filter(resource)).toBe(true);
    expect(filter({ ...resource, fansub: { id: 2, name: 'GMTeam' } })).toBe(false);
    expect(filter({ ...resource, publisher: { id: 3, name: 'Resona' } })).toBe(false);
  });
});
