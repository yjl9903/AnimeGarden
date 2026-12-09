import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchAPI } from '@animegarden/client';

import { getCalendars } from '../src/query/subject.server';

import {
  handleSitemapHeadRequest,
  handleSitemapIndexHeadRequest,
  handleSitemapIndexRequest,
  handleSitemapRequest
} from '../src/sitemap/index.server';

vi.mock('@animegarden/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@animegarden/client')>();

  return {
    ...actual,
    fetchAPI: vi.fn(async (path: string) => {
      if (path === 'teams') {
        return { teams: [{ name: 'TestTeam' }] };
      }

      if (path === 'sitemaps/subjects') {
        return { subjects: [{ id: 1234 }] };
      }

      if (path === 'sitemaps/2020/1') {
        return { resources: [{ provider: 'dmhy', providerId: 'abc-1' }] };
      }

      throw new Error(`Unexpected sitemap fetch: ${path}`);
    })
  };
});

vi.mock('../src/query/subject.server', () => ({
  getCalendars: vi.fn(async () => [
    { season: '2026-10', is_active: false, updated_at: new Date('2026-07-01') },
    { season: '2026-07', is_active: true, updated_at: new Date('2026-07-01') }
  ])
}));

const request = (pathname: string) => new Request(`https://animes.garden${pathname}`);

describe('sitemap server routes', () => {
  beforeEach(() => {
    vi.mocked(fetchAPI).mockClear();
  });

  it('serves the sitemap index', async () => {
    const response = await handleSitemapIndexRequest(request('/sitemap-index.xml'));
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/xml');
    expect(xml).toContain('<loc>https://animes.garden/sitemap-0.xml</loc>');
    expect(xml).toContain('<loc>https://animes.garden/sitemap-fansubs.xml</loc>');
    expect(xml).toContain('<loc>https://animes.garden/sitemap-subjects.xml</loc>');
    expect(xml).toContain('<loc>https://animes.garden/sitemap-2020-01.xml</loc>');
  });

  it('serves sitemap HEAD requests with ETag validators', async () => {
    const indexHead = await handleSitemapIndexHeadRequest(request('/sitemap-index.xml'));
    const indexEtag = indexHead.headers.get('etag');
    const staticHead = await handleSitemapHeadRequest(request('/sitemap-0.xml'));

    expect(indexHead.status).toBe(200);
    expect(indexHead.headers.get('content-type')).toContain('application/xml');
    expect(indexEtag).toMatch(/^"[0-9a-f]+"$/);
    expect(await indexHead.text()).toBe('');
    expect(staticHead.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);

    const notModified = await handleSitemapIndexHeadRequest(
      new Request('https://animes.garden/sitemap-index.xml', {
        method: 'HEAD',
        headers: {
          'If-None-Match': indexEtag!
        }
      })
    );

    expect(notModified.status).toBe(304);
    expect(notModified.headers.get('etag')).toBe(indexEtag);
    expect(await notModified.text()).toBe('');
  });

  it('serves the static sitemap', async () => {
    const response = await handleSitemapRequest(request('/sitemap-0.xml'));
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(xml).toContain('<loc>https://animes.garden/</loc>');
    expect(xml).toContain('<loc>https://animes.garden/skills</loc>');
    expect(xml).not.toContain('<loc>https://animes.garden/anime</loc>');
    expect(xml).toContain('<loc>https://animes.garden/docs/api</loc>');
  });

  it('maps upstream teams, subjects, and monthly details', async () => {
    const fansubs = await (await handleSitemapRequest(request('/sitemap-fansubs.xml'))).text();
    const subjects = await (await handleSitemapRequest(request('/sitemap-subjects.xml'))).text();
    const monthly = await (await handleSitemapRequest(request('/sitemap-2020-01.xml'))).text();

    expect(fansubs).toContain('<loc>https://animes.garden/resources/1?fansub=TestTeam</loc>');
    expect(subjects).toContain('<loc>https://animes.garden/subject/1234</loc>');
    expect(monthly).toContain('<loc>https://animes.garden/detail/dmhy/abc-1</loc>');
    expect(fetchAPI).toHaveBeenCalledWith(
      'teams',
      undefined,
      expect.objectContaining({ baseURL: 'https://api.animes.garden/', retry: 5 })
    );
    expect(fetchAPI).toHaveBeenCalledWith(
      'sitemaps/subjects',
      undefined,
      expect.objectContaining({ baseURL: 'https://api.animes.garden/', retry: 5 })
    );
    expect(fetchAPI).toHaveBeenCalledWith(
      'sitemaps/2020/1',
      undefined,
      expect.objectContaining({ baseURL: 'https://api.animes.garden/', retry: 5 })
    );
  });

  it('revalidates a monthly ETag as individual resources disappear and return', async () => {
    const url = 'https://animes.garden/sitemap-2020-01.xml';
    const month = (ids: string[]) =>
      vi.mocked(fetchAPI).mockResolvedValueOnce({
        resources: ids.map((providerId) => ({ provider: 'dmhy', providerId }))
      });
    month(['123', '456']);
    const warm = await handleSitemapHeadRequest(new Request(url, { method: 'HEAD' }));
    const conditional = new Request(url, {
      method: 'HEAD',
      headers: { 'If-None-Match': warm.headers.get('etag')! }
    });
    month(['456']);
    const changed = await handleSitemapHeadRequest(conditional);
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).not.toBe(warm.headers.get('etag'));
    month(['456']);
    const partial = await (await handleSitemapRequest(new Request(url))).text();
    expect(partial).toContain('/dmhy/456');
    expect(partial).not.toContain('/dmhy/123');
    month([]);
    const empty = await handleSitemapRequest(new Request(url));
    expect(empty.status).toBe(200);
    expect(await empty.text()).toMatch(/<urlset[^>]*><\/urlset>/);
    month(['123', '456']);
    expect((await handleSitemapHeadRequest(conditional)).status).toBe(304);
  });

  it('maps calendar seasons', async () => {
    const calendar = await (await handleSitemapRequest(request('/sitemap-calendar.xml'))).text();

    expect(calendar).toContain('<loc>https://animes.garden/calendar/2026-10</loc>');
    expect(calendar).toContain('<loc>https://animes.garden/calendar/2026-07</loc>');
    expect(getCalendars).toHaveBeenCalled();
  });

  it('does not forward upstream API noindex headers to public sitemaps', async () => {
    const { fetchAPI: actualFetchAPI } =
      await vi.importActual<typeof import('@animegarden/client')>('@animegarden/client');
    const cases = [
      {
        pathname: '/sitemap-fansubs.xml',
        data: { teams: [{ name: 'TestTeam' }] },
        url: 'https://animes.garden/resources/1?fansub=TestTeam'
      },
      {
        pathname: '/sitemap-subjects.xml',
        data: { subjects: [{ id: 1234 }] },
        url: 'https://animes.garden/subject/1234'
      },
      {
        pathname: '/sitemap-2020-01.xml',
        data: { resources: [{ provider: 'dmhy', providerId: 'abc-1' }] },
        url: 'https://animes.garden/detail/dmhy/abc-1'
      }
    ];

    for (const { pathname, data, url } of cases) {
      // Exercise the real client parsing against an API response carrying noindex.
      vi.mocked(fetchAPI).mockImplementationOnce((path, init, options) =>
        actualFetchAPI(path, init, {
          ...options,
          fetch: async () => Response.json(data, { headers: { 'X-Robots-Tag': 'noindex' } })
        })
      );

      const response = await handleSitemapRequest(request(pathname));

      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toContain('application/xml');
      expect(response.headers.get('X-Robots-Tag')).toBeNull();
      expect(await response.text()).toContain(`<loc>${url}</loc>`);
    }
  });

  it('returns 404 for unknown sitemap names', async () => {
    const response = await handleSitemapRequest(request('/sitemap-nope.xml'));

    expect(response.status).toBe(404);
    expect(fetchAPI).not.toHaveBeenCalled();
  });
});
