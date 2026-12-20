import { consola } from 'consola';
import { drizzle, type RemoteCallback } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';

import { ScraperProviders } from '../src/providers/index.ts';
import { DetailsManager } from '../src/resources/details.ts';

describe('DetailsManager info hash lookup', () => {
  const hex = '334edb661d53c95231b1385eed8927c9c766b92a';
  const base32 = 'GNHNWZQ5KPEVEMNRHBPO3CJHZHDWNOJK';

  function createLookup(rows: unknown[][]) {
    const execute = vi.fn<RemoteCallback>().mockResolvedValue({ rows });
    const manager = new DetailsManager({ database: drizzle(execute) } as any, consola);
    const getByProviderId = vi.spyOn(manager, 'getByProviderId').mockResolvedValue({
      resource: undefined,
      detail: undefined,
      isDeleted: false,
      duplicatedId: undefined
    });
    return { manager, execute, getByProviderId };
  }

  it.each([hex.toUpperCase(), ` ${base32.toLowerCase()} `])(
    'looks up both encodings with exact magnet comparisons for %s',
    async (hash) => {
      const { manager, execute, getByProviderId } = createLookup([]);

      expect((await manager.getByInfoHash(hash)).resource).toBeUndefined();

      expect(execute).toHaveBeenCalledOnce();
      const [sql, params] = execute.mock.calls[0];
      expect(sql).toContain('where "resources"."magnet" in (');
      expect(sql).not.toContain('limit');
      expect(params).toEqual([
        `magnet:?xt=urn:btih:${hex}`,
        `magnet:?xt=urn:btih:${hex.toUpperCase()}`,
        `magnet:?xt=urn:btih:${base32}`,
        `magnet:?xt=urn:btih:${base32.toLowerCase()}`
      ]);
      expect(getByProviderId).not.toHaveBeenCalled();
    }
  );

  // Drizzle's Postgres proxy returns columns in the order of the candidate select.
  function candidate(
    id: number,
    provider: string,
    day: number,
    {
      deleted = false,
      root = null,
      hidden = false
    }: {
      deleted?: boolean | null;
      root?: number | null;
      hidden?: boolean;
    } = {}
  ) {
    return [
      id,
      provider,
      String(id),
      `https://example.com/${id}`,
      `2026-01-0${day}T00:00:00Z`,
      deleted,
      root,
      hidden,
      `magnet:?xt=urn:btih:${hex}`
    ];
  }

  async function lookupWinner(rows: unknown[][], hash = hex) {
    const { manager, getByProviderId } = createLookup(rows);
    await manager.getByInfoHash(hash);
    expect(getByProviderId).toHaveBeenCalledOnce();
    const [provider, providerId] = getByProviderId.mock.calls[0];
    return [provider, providerId];
  }

  it.each([
    ['dmhy', 'moe'],
    ['moe', 'mikan'],
    ['mikan', 'ani']
  ])(
    'prefers %s over %s among multiple roots even when published later',
    async (preferred, other) => {
      const rows = [candidate(1, other, 1), candidate(2, preferred, 2)];
      expect(await lookupWinner(rows, base32)).toEqual([preferred, '2']);
    }
  );

  it('breaks ties by earliest publication and then smallest resource ID', async () => {
    const rows = [candidate(1, 'dmhy', 2), candidate(3, 'dmhy', 1), candidate(2, 'dmhy', 1)];
    expect(await lookupWinner(rows)).toEqual(['dmhy', '2']);
  });

  it('keeps a hidden live root ahead of a visible duplicate from a preferred source', async () => {
    const rows = [candidate(1, 'dmhy', 1, { root: 2 }), candidate(2, 'moe', 2, { hidden: true })];
    expect(await lookupWinner(rows)).toEqual(['moe', '2']);
  });

  it('falls back within the hash when all live matches point to missing or deleted roots', async () => {
    const deleted = candidate(1, 'dmhy', 1, { deleted: true });
    const rows = [
      deleted,
      candidate(2, 'ani', 2, { root: 1 }),
      candidate(3, 'moe', 3, { root: 99 }),
      candidate(4, 'dmhy', 1, { deleted: null })
    ];
    expect(await lookupWinner(rows)).toEqual(['moe', '3']);
    expect(await lookupWinner([deleted])).toEqual(['dmhy', '1']);
  });

  it('uses fresh flags with cached detail and ignores cached resource data for another magnet', async () => {
    const execute = vi.fn<RemoteCallback>().mockResolvedValue({
      rows: [candidate(2, 'moe', 2, { hidden: true })]
    });
    const cached = {
      resource: { id: 2, magnet: `magnet:?xt=urn:btih:${hex}`, isDetailHidden: false },
      detail: { description: 'cached body' },
      isDeleted: true,
      duplicatedId: 1
    };
    const manager = new DetailsManager(
      {
        database: drizzle(execute),
        publisherRedis: { get: async () => JSON.stringify(cached) },
        modules: { resources: { query: { transform: (row: unknown) => row } } }
      } as any,
      consola
    );

    expect(await manager.getByInfoHash(hex)).toMatchObject({
      resource: { id: 2, isDetailHidden: true },
      detail: { description: 'cached body' },
      isDeleted: false,
      duplicatedId: null
    });
    expect(execute).toHaveBeenCalledOnce();

    cached.resource.magnet = 'magnet:?xt=urn:btih:' + '0'.repeat(40);
    execute
      .mockResolvedValueOnce({ rows: [candidate(2, 'moe', 2)] })
      .mockResolvedValueOnce({ rows: [] });
    expect((await manager.getByInfoHash(hex)).resource).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('skips invalid hashes without querying the database', async () => {
    const { manager, execute } = createLookup([]);
    expect((await manager.getByInfoHash('invalid')).resource).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('DetailsManager Redis cache', () => {
  it('restores resource dates before transforming a cached detail', async () => {
    const createdAt = '2026-07-26T12:00:00.000Z';
    const fetchedAt = '2026-07-26T12:30:00.000Z';
    const detailFetchedAt = '2026-07-26T13:00:00.000Z';
    const get = vi.fn(async () =>
      JSON.stringify({
        resource: {
          id: 1,
          provider: 'dmhy',
          providerId: '723509',
          title: 'cached resource',
          href: 'https://share.dmhy.org/topics/view/723509',
          type: '动画',
          magnet: '',
          tracker: '',
          size: 0,
          createdAt,
          fetchedAt,
          publisherId: 1,
          fansubId: null,
          subjectId: null,
          isDeleted: false,
          duplicatedId: null,
          metadata: null
        },
        detail: {
          id: 1,
          description: '',
          magnets: [],
          files: [],
          hasMoreFiles: false,
          fetchedAt: detailFetchedAt
        },
        isDeleted: false
      })
    );
    const transform = vi.fn(async (resource) => ({
      createdAt: resource.createdAt.toISOString(),
      fetchedAt: resource.fetchedAt.toISOString()
    }));
    const logger = {
      withTag: vi.fn(() => logger)
    };
    const manager = new DetailsManager(
      {
        publisherRedis: { get },
        database: {
          select: vi.fn(() => {
            throw new Error('database should not be queried on a cache hit');
          })
        },
        modules: {
          resources: {
            query: { transform }
          }
        }
      } as any,
      logger as any
    );
    const scrape = vi.fn();

    const result = await manager.getByProviderId('dmhy', '723509', scrape);

    expect(get).toHaveBeenCalledWith('details:dmhy:723509');
    expect(scrape).not.toHaveBeenCalled();
    expect(transform).toHaveBeenCalledWith(
      expect.objectContaining({
        createdAt: new Date(createdAt),
        fetchedAt: new Date(fetchedAt)
      })
    );
    expect(result.resource).toEqual({ createdAt, fetchedAt });
    expect(result.detail?.fetchedAt).toEqual(new Date(detailFetchedAt));
  });

  it('deletes one resource detail cache by provider id', async () => {
    const del = vi.fn().mockResolvedValue(1);
    const logger = {
      withTag: vi.fn(() => logger),
      warn: vi.fn(),
      error: vi.fn()
    };
    const manager = new DetailsManager({ publisherRedis: { del } } as any, logger as any);

    await manager.deleteRedisCache('dmhy', '723509');

    expect(del).toHaveBeenCalledWith('details:dmhy:723509');
  });

  it('forces a provider detail refetch through the normal detail URL resolution', async () => {
    const previousProvider = ScraperProviders.get('ani');
    const getDetailURL = vi.fn().mockResolvedValue({
      provider: 'ani',
      providerId: '12345',
      href: '12345'
    });
    const fetchResourceDetail = vi.fn().mockResolvedValue({ description: 'fresh' });
    ScraperProviders.set('ani', { name: 'ani', getDetailURL, fetchResourceDetail } as any);

    const logger = {
      withTag: vi.fn(() => logger)
    };
    const manager = new DetailsManager({} as any, logger as any);
    const getByProviderId = vi
      .spyOn(manager, 'getByProviderId')
      .mockResolvedValue({ detail: { description: 'fresh' } } as any);

    try {
      await expect(manager.forceRefreshByProviderId('ani', '12345')).resolves.toBe(true);
      expect(getDetailURL).toHaveBeenCalledWith(expect.anything(), '12345');
      expect(getByProviderId).toHaveBeenCalledWith('ani', '12345', expect.any(Function), {
        force: true
      });

      const scraper = getByProviderId.mock.calls[0][2];
      await scraper();
      expect(fetchResourceDetail).toHaveBeenCalledWith(expect.anything(), '12345');
    } finally {
      if (previousProvider) {
        ScraperProviders.set('ani', previousProvider);
      } else {
        ScraperProviders.delete('ani');
      }
    }
  });
});

describe('DetailsManager avatar repair', () => {
  it.each(['publisher', 'fansub'] as const)(
    'handles a failed %s avatar write inside the detail repair task',
    async (party) => {
      const error = new Error('statement timeout');
      const insertUsers = vi.fn().mockResolvedValue([]);
      const insertTeams = vi.fn().mockResolvedValue([]);
      (party === 'publisher' ? insertUsers : insertTeams).mockRejectedValue(error);
      const found = { id: 31, provider: 'dmhy', providerId: '123', isDeleted: false };
      const resource = {
        magnet: 'magnet:existing',
        publisher: { name: 'Publisher', avatar: party === 'publisher' ? null : 'avatar' },
        fansub: { name: 'Fansub', avatar: party === 'fansub' ? null : 'avatar' }
      };
      const detail = { id: 31, description: 'Fresh detail', fetchedAt: new Date() };
      const where = vi.fn().mockResolvedValueOnce([found]).mockResolvedValueOnce([]);
      const logger = {
        withTag: vi.fn(() => logger),
        info: vi.fn(),
        success: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
      };
      const manager = new DetailsManager(
        {
          database: { select: () => ({ from: () => ({ where }) }) },
          modules: {
            resources: { query: { transform: async () => resource } },
            users: { insertUsers },
            teams: { insertTeams }
          }
        } as any,
        logger as any
      );
      vi.spyOn(manager, 'insertDetail').mockResolvedValue(detail as any);
      const scrape = vi.fn().mockResolvedValue({
        createdAt: '2026-10-31T00:00:00Z',
        publisher: { id: 'p', name: 'Publisher', avatar: 'new-avatar' },
        fansub: { id: 'f', name: 'Fansub', avatar: 'new-avatar' }
      });

      const result = await manager.getByProviderId('dmhy', '123', scrape, { force: true });

      expect(result.detail).toEqual(detail);
      expect(party === 'publisher' ? insertUsers : insertTeams).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(error);
      expect(logger.warn).toHaveBeenCalledWith('Fail fixing resource detail of dmhy:123');
    }
  );
});
