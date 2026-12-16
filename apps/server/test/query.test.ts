import { drizzle } from 'drizzle-orm/pg-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hash } from 'ohash';

import { RESOURCES_TASK_PREFETCH_MAX_COUNT } from '../src/constants';
import { ResourcesSlowQueryBusyError } from '../src/error';
import { TitlePool } from '../src/resources/pool';
import { QueryManager, Task } from '../src/resources/query';

import type { DatabaseFilterOptions, DatabaseResource } from '../src/resources/types';

function createResource(id: number): DatabaseResource {
  const createdAt = new Date(`2026-01-01T00:00:${String(id % 60).padStart(2, '0')}.000Z`);

  return {
    id,
    provider: 'dmhy',
    providerId: String(id),
    title: `resource-${id}`,
    href: `/resource/${id}`,
    type: '动画',
    magnet: `magnet:?xt=urn:btih:${String(id).padStart(40, '0')}`,
    tracker: '',
    size: id,
    createdAt,
    fetchedAt: createdAt,
    publisherId: 1,
    fansubId: null,
    subjectId: null,
    isDeleted: false,
    duplicatedId: null,
    metadata: null
  };
}

function createTask(total: number, options: DatabaseFilterOptions = {}) {
  const findFromRedis = vi.fn(
    async (_filter: DatabaseFilterOptions, offset: number, limit: number) => {
      const count = Math.max(0, Math.min(limit, total - offset));
      return Array.from({ length: count }, (_, index) => createResource(offset + index + 1));
    }
  );

  const query = {
    system: {
      modules: {}
    },
    findFromRedis
  } as any;

  return {
    task: new Task(query, 'task', options),
    findFromRedis
  };
}

function createManager(mockPrefetch = true) {
  const logger = {
    withTag: vi.fn(() => logger),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
  };

  const manager = new QueryManager(
    {
      database: {},
      slowDatabase: undefined,
      slowQueryConnection: undefined,
      options: {},
      disposables: [],
      modules: {
        providers: {
          timestamp: new Date('2026-01-01T00:00:00.000Z')
        }
      }
    } as any,
    logger as any
  ) as any;

  if (mockPrefetch) manager.findFromRedis = vi.fn(async () => []);

  return {
    manager,
    findFromRedis: manager.findFromRedis
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(['findFromRedis', 'findFromAccurateQuery'] as const)(
  '%s Redis resilience',
  (path) => {
    function setup() {
      vi.useFakeTimers();
      const { manager } = createManager(false);
      const redis = {
        status: 'ready',
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue('OK')
      };
      manager.system.publisherRedis = redis;
      const expected = [createResource(1)];
      const database = vi.spyOn(manager, 'findFromDatabase').mockResolvedValue(expected);
      return { manager, redis, database, expected };
    }

    it('uses healthy Redis hits without querying the database', async () => {
      const { manager, redis, database, expected } = setup();
      redis.get.mockResolvedValue(JSON.stringify(expected));

      await expect(manager[path]({}, 0, 10)).resolves.toEqual(expected);

      expect(database).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('bounds stalled reads, bypasses both paths during cooldown, and retries afterwards', async () => {
      const { manager, redis, database, expected } = setup();
      let rejectRead!: (error: Error) => void;
      redis.get.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          })
      );

      const pending = manager[path]({}, 0, 10);
      await vi.advanceTimersByTimeAsync(499);
      expect(database).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toEqual(expected);
      expect(redis.set).not.toHaveBeenCalled();

      // A late failure must be consumed without affecting the successful response.
      rejectRead(new Error('late read failure'));
      const otherPath = path === 'findFromRedis' ? 'findFromAccurateQuery' : 'findFromRedis';
      await expect(manager[otherPath]({}, 10, 10)).resolves.toEqual(expected);
      expect(redis.get).toHaveBeenCalledTimes(1);
      expect(redis.set).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(30_000);
      redis.get.mockResolvedValue(JSON.stringify(expected));
      await expect(manager[path]({}, 20, 10)).resolves.toEqual(expected);
      expect(redis.get).toHaveBeenCalledTimes(2);
      expect(database).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('returns database results before a stalled write and bypasses Redis after its timeout', async () => {
      const { manager, redis, expected } = setup();
      let rejectWrite!: (error: Error) => void;
      redis.set.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectWrite = reject;
          })
      );

      // No timer advancement: returning this result must not wait for SET.
      await expect(manager[path]({}, 0, 10)).resolves.toEqual(expected);
      expect(redis.set).toHaveBeenCalledWith(
        expect.any(String),
        JSON.stringify(expected),
        'EX',
        300
      );

      await vi.advanceTimersByTimeAsync(500);
      rejectWrite(new Error('late write failure'));
      await expect(manager[path]({}, 10, 10)).resolves.toEqual(expected);
      expect(redis.get).toHaveBeenCalledTimes(1);
      expect(redis.set).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['get', 'set'] as const)(
      'falls back on %s rejection and skips subsequent cache access',
      async (command) => {
        const { manager, redis, expected } = setup();
        redis[command].mockRejectedValue(new Error('Redis unavailable'));

        await expect(manager[path]({}, 0, 10)).resolves.toEqual(expected);
        await expect(manager[path]({}, 10, 10)).resolves.toEqual(expected);

        expect(redis.get).toHaveBeenCalledTimes(1);
        expect(redis.set).toHaveBeenCalledTimes(command === 'set' ? 1 : 0);
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
      }
    );

    it('skips disconnected Redis and uses it once ready', async () => {
      const { manager, redis, expected } = setup();
      redis.status = 'reconnecting';
      await expect(manager[path]({}, 0, 10)).resolves.toEqual(expected);
      expect(redis.get).not.toHaveBeenCalled();
      expect(redis.set).not.toHaveBeenCalled();

      redis.status = 'ready';
      await expect(manager[path]({}, 10, 10)).resolves.toEqual(expected);
      expect(redis.get).toHaveBeenCalledTimes(1);
      expect(redis.set).toHaveBeenCalledTimes(1);
    });
  }
);

describe('query cache garbage collection', () => {
  it('keeps scheduling task GC after a failed run', async () => {
    vi.useFakeTimers();
    const { manager } = createManager();
    (manager.system as any).options.profile = 'cron';
    (manager.findFromRedis as any).startGC = vi.fn();
    (manager.findFromRedis as any).stopGC = vi.fn();

    const clearDeadTasks = vi
      .spyOn(manager as any, 'clearDeadTasks')
      .mockRejectedValueOnce(new Error('task GC failed'))
      .mockResolvedValue(undefined);

    await manager.initialize();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);

    expect(clearDeadTasks).toHaveBeenCalledTimes(2);
  });

  it('keeps scheduling string pool cleanup after a failed run', async () => {
    vi.useFakeTimers();
    const { manager } = createManager();
    (manager.system as any).options.profile = 'cron';
    (manager.findFromRedis as any).startGC = vi.fn();
    (manager.findFromRedis as any).stopGC = vi.fn();

    const clearTitlePool = vi
      .spyOn(TitlePool, 'clear')
      .mockImplementationOnce(() => {
        throw new Error('string pool cleanup failed');
      })
      .mockImplementation(() => undefined);

    await manager.initialize();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

    expect(clearTitlePool).toHaveBeenCalledTimes(2);
  });

  it('deletes expired tasks without removing a newer interned resource object', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const { manager } = createManager();
    const task = new Task(manager, 'expired-task', {});
    const staleResource = createResource(1);
    const freshResource = { ...staleResource, subjectId: 638497 };

    task.ok = true;
    task.fetchedAt = new Date('2026-08-20T09:00:00.000Z');
    task.resources = [staleResource];
    task.prefetchCount = task.resources.length;
    (manager.tasks as Map<string, Task>).set(task.key, task);
    (manager.resources as Map<string, Map<string, DatabaseResource>>).set(
      staleResource.provider,
      new Map([[staleResource.providerId, freshResource]])
    );

    await (manager as any).clearDeadTasks();

    expect((manager.tasks as Map<string, Task>).has(task.key)).toBe(false);
    expect(
      (manager.resources as Map<string, Map<string, DatabaseResource>>)
        .get(staleResource.provider)
        ?.get(staleResource.providerId)
    ).toBe(freshResource);
  });

  it('releases an expired task intern entry when the object is still current', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00.000Z'));
    const { manager } = createManager();
    const task = new Task(manager, 'expired-task', {});
    const resource = createResource(1);

    task.ok = true;
    task.fetchedAt = new Date('2026-08-20T09:00:00.000Z');
    task.resources = [resource];
    task.prefetchCount = task.resources.length;
    (manager.tasks as Map<string, Task>).set(task.key, task);
    (manager.resources as Map<string, Map<string, DatabaseResource>>).set(
      resource.provider,
      new Map([[resource.providerId, resource]])
    );

    await (manager as any).clearDeadTasks();

    expect((manager.tasks as Map<string, Task>).has(task.key)).toBe(false);
    expect(
      (manager.resources as Map<string, Map<string, DatabaseResource>>).has(resource.provider)
    ).toBe(false);
  });
});

describe('resource filters', () => {
  it.each([undefined, 'dmhy'])(
    'restricts only cross-provider SQL to roots (%s)',
    async (provider) => {
      const { manager } = createManager();
      const execute = vi.fn(async (_sql: string) => ({ rows: [] }));
      manager.system.database = drizzle(execute);
      await manager.findFromDatabase({ provider, include: ['show'] }, 0, 10);
      const [sql] = execute.mock.calls[0];
      expect(sql.includes('"duplicated_id" is null')).toBe(!provider);
      expect(sql.includes('"provider_name" =')).toBe(!!provider);
    }
  );

  it('paginates provider results including duplicates without using the root-only Task', async () => {
    const { manager, findFromRedis } = createManager();
    const row = { ...createResource(2), duplicatedId: 1 };
    const filter = { provider: 'dmhy', types: ['动画'] };
    const database = vi
      .spyOn(manager, 'findFromDatabase')
      .mockResolvedValue([row, createResource(3)]);
    const result = await manager.findFromTask(filter, 2, 1);
    expect(result).toEqual({ resources: [row], hasMore: true });
    expect(database).toHaveBeenCalledWith(filter, 1, 2, { allowSlowQueryFallback: true });
    expect(findFromRedis).not.toHaveBeenCalled();
    expect(manager.downgrade.size).toBe(0);

    const task = new Task(manager, 'global', {});
    task.resources = [row, createResource(3)];
    expect((await task.fetch({}, 1, 10)).resources).toEqual([createResource(3)]);
  });

  it('keeps provider Redis results independent from shared Task rows', async () => {
    const { manager } = createManager();
    const [root] = manager.hydrateResources([createResource(1)]);
    const duplicate = { ...root, duplicatedId: 2, title: 'updated' };
    manager.system.publisherRedis = {
      status: 'ready',
      get: vi.fn().mockResolvedValue(JSON.stringify([duplicate]))
    };
    const result = await manager.findFromTask({ provider: 'dmhy' }, 1, 10);
    expect(result.resources).toEqual([duplicate]);
    expect(root.duplicatedId).toBeNull();
  });

  it('uses literal title fragments for SQL and Task filtering', async () => {
    const { manager } = createManager();
    const execute = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: [] }));
    manager.system.database = drizzle(execute);
    const options = manager.normalizeDatabaseFilterOptions({
      include: [' ', ' SAC_2045 ', '100%'],
      keywords: [String.raw`A\B`, ' 1080P '],
      exclude: ['  ', '50%_OFF']
    });

    await manager.findFromDatabase(options, 0, 10);
    const [sql, params] = execute.mock.calls[0];
    expect(sql).toMatch(/ilike \$\d+ or .* ilike \$\d+\) and .* ilike .* not ilike /i);
    expect(params.slice(1, -1)).toEqual([
      '%sac\\_2045%',
      '%100\\%%',
      '%a\\\\b%',
      '%1080p%',
      '%50\\%\\_off%'
    ]);

    const task = new Task(manager, 'titles', options);
    task.resources = ['SAC_2045', 'SACX2045', '100%', '1000', '100% 50%_OFF'].map((title, i) => ({
      ...createResource(i + 1),
      title: title + String.raw` A\B 1080P`
    }));
    const result = await task.fetch(options, 1, 10);
    expect(result.resources.map((r) => r.id)).toEqual([1, 3]);
  });

  it('ignores a blank include without dropping the remaining keyword or exclusion', async () => {
    const { manager } = createManager();
    const options = manager.normalizeDatabaseFilterOptions({
      include: [' '],
      keywords: [' 1080p '],
      exclude: ['合集']
    });
    const task = new Task(manager, 'keywords', options);
    task.resources = ['1080p', '720p', '1080p 合集'].map((title, i) => ({
      ...createResource(i + 1),
      title
    }));
    const result = await task.fetch(options, 1, 10);
    expect(result.resources.map((r) => r.id)).toEqual([1]);
  });

  it('keeps NULL fansubs in bangumi SQL and cached results', async () => {
    const { manager } = createManager();
    const execute = vi.fn(async (_sql: string) => ({ rows: [] }));
    manager.system.database = drizzle(execute);
    manager.system.modules.users = { getByName: () => undefined };
    manager.system.modules.teams = {
      getByName: (name: string) => (name === 'GMTeam' ? { id: 7 } : undefined)
    };
    const options = { preset: 'bangumi' } as const;

    await manager.findFromDatabase(options, 0, 10);
    expect(execute.mock.calls[0][0]).toMatch(/"fansub_id" is null or .*"fansub_id" not in/i);

    const task = new Task(manager, 'bangumi', options);
    task.resources = [null, 7, 8].map((fansubId, i) => ({ ...createResource(i + 1), fansubId }));
    const result = await task.fetch(options, 1, 10);
    expect(result.resources.map((r) => r.id)).toEqual([1, 3]);
  });
});

describe('Task prefetch', () => {
  it('checks the current cache before expanding an already warm task', async () => {
    const dbOptions: DatabaseFilterOptions = { search: ['test'] };
    const taskOptions: DatabaseFilterOptions = {
      search: dbOptions.search,
      exclude: dbOptions.exclude
    };
    const { manager, findFromRedis } = createManager();
    const task = new Task(manager, hash(taskOptions), taskOptions);

    task.ok = true;
    task.hasMore = true;
    task.resources = Array.from({ length: 60 }, (_, index) => createResource(index + 1));
    task.prefetchCount = task.resources.length;

    (manager.tasks as Map<string, Task>).set(task.key, task);

    const resp = await manager.findFromTask(dbOptions, 1, 30);

    expect(findFromRedis).not.toHaveBeenCalled();
    expect(resp.resources).toHaveLength(30);
    expect(resp.hasMore).toBe(true);
    expect(task.prefetchCount).toBe(60);
  });

  it('reuses prefetched resources for concurrent and subsequent requests', async () => {
    const { task, findFromRedis } = createTask(300, { search: ['test'] });

    await Promise.all([task.prefetch(0, 30), task.prefetch(0, 30)]);

    expect(findFromRedis).toHaveBeenCalledTimes(1);
    expect(task.prefetchCount).toBeGreaterThan(0);

    const prefetchedCount = task.prefetchCount;
    await task.prefetch(0, 30);

    expect(findFromRedis).toHaveBeenCalledTimes(1);
    expect(task.prefetchCount).toBe(prefetchedCount);

    await task.prefetch(task.prefetchCount, 30);

    expect(findFromRedis).toHaveBeenCalledTimes(2);
    expect(task.prefetchCount).toBeGreaterThan(prefetchedCount);
  });

  it('stops expanding after hitting the total prefetch cap', async () => {
    const { task, findFromRedis } = createTask(RESOURCES_TASK_PREFETCH_MAX_COUNT + 500, {
      search: ['test']
    });

    await task.prefetch(0, 1000);
    while (task.canPrefetchMore()) {
      await task.prefetch(task.prefetchCount, 1000);
    }

    expect(task.prefetchCount).toBe(RESOURCES_TASK_PREFETCH_MAX_COUNT);
    expect(task.hasMore).toBe(true);
    expect(task.canPrefetchMore()).toBe(false);

    const called = findFromRedis.mock.calls.length;
    await task.prefetch(task.prefetchCount, 1000);

    expect(findFromRedis).toHaveBeenCalledTimes(called);
  });

  it('reopens capped tasks after cached resources are removed', async () => {
    const { task, findFromRedis } = createTask(RESOURCES_TASK_PREFETCH_MAX_COUNT + 500, {
      search: ['test']
    });

    await task.prefetch(0, 1000);
    while (task.canPrefetchMore()) {
      await task.prefetch(task.prefetchCount, 1000);
    }

    const removed = new Set(task.resources.slice(-5).map((resource) => resource.id));
    const calls = findFromRedis.mock.calls.length;

    task.removeResources(removed);

    expect(task.prefetchCount).toBe(RESOURCES_TASK_PREFETCH_MAX_COUNT - removed.size);
    expect(task.canPrefetchMore()).toBe(true);

    await task.prefetch(task.prefetchCount, 1000);

    expect(findFromRedis).toHaveBeenCalledTimes(calls + 1);
  });
});

describe('resource response transform', () => {
  it('updates the visibility of a shared resource when a query reloads it', () => {
    const { manager } = createManager();
    const row = createResource(1);
    const [cached] = manager.hydrateResources([row]);
    for (const isDetailHidden of [true, false]) {
      const [refreshed] = manager.hydrateResources([{ ...row, isDetailHidden }]);
      expect(refreshed).toBe(cached);
      expect(cached.isDetailHidden).toBe(isDetailHidden);
    }
  });

  it('reads detail visibility from the list rows, including older cached rows', async () => {
    const { manager } = createManager();
    manager.system.modules.users = { getById: async () => ({ id: 1, name: 'publisher' }) };
    manager.system.modules.teams = { getById: vi.fn() };
    const rows = [
      { ...createResource(1), isDetailHidden: true },
      { ...createResource(2), isDetailHidden: false },
      createResource(3)
    ];
    const read = vi
      .spyOn(manager, 'findFromTask')
      .mockResolvedValue({ resources: rows, hasMore: false });

    const list = await manager.find({}, { page: 1, pageSize: 3 });

    expect(read).toHaveBeenCalledTimes(1);
    expect(list.resources).toMatchObject(
      rows.map((r) => ({
        providerId: r.providerId,
        magnet: r.magnet,
        isDetailHidden: r.isDetailHidden ?? false
      }))
    );
    expect(await manager.transform(rows[0])).toHaveProperty('isDetailHidden', true);
  });

  it('converts the database KiB size to bytes', async () => {
    const { manager } = createManager();
    (manager.system as any).modules.users = {
      getById: vi.fn().mockResolvedValue({ id: 1, name: 'publisher' })
    };
    (manager.system as any).modules.teams = {
      getById: vi.fn()
    };

    const resource = await manager.transform(createResource(1536));

    expect(resource.size).toBe(1572864);
  });
});

describe('resources slow query fallback', () => {
  it('coalesces concurrent downgraded queries on the accurate path', async () => {
    const { manager } = createManager();
    const expected = [createResource(1)];

    vi.spyOn(manager as any, 'readRedisQueryCache').mockResolvedValue(undefined);
    vi.spyOn(manager as any, 'writeRedisQueryCache').mockResolvedValue(undefined);

    const findFromDatabase = vi
      .spyOn(manager, 'findFromDatabase')
      .mockImplementation(async () => expected);

    const [resp1, resp2] = await Promise.all([
      (manager as any).findFromAccurateQuery({}, 0, 10),
      (manager as any).findFromAccurateQuery({}, 0, 10)
    ]);

    expect(resp1).toEqual(expected);
    expect(resp2).toEqual(expected);
    expect(findFromDatabase).toHaveBeenCalledTimes(1);
    expect(findFromDatabase).toHaveBeenCalledWith({}, 0, 10, {
      allowSlowQueryFallback: true
    });
  });

  it('falls back to the extended-timeout lane after a statement timeout', async () => {
    const { manager } = createManager();
    const expected = [createResource(1)];

    const executeResourcesQuery = vi
      .spyOn(manager as any, 'executeResourcesQuery')
      .mockRejectedValueOnce(new Error('canceling statement due to statement timeout'))
      .mockResolvedValueOnce(expected);

    const slowQueryConnection = {
      unsafe: vi
        .fn()
        .mockResolvedValueOnce([{ locked: true }])
        .mockResolvedValueOnce([{ pg_advisory_unlock: true }])
    };

    (manager.system as any).slowDatabase = {};
    (manager.system as any).slowQueryConnection = slowQueryConnection;

    const resp = await manager.findFromDatabase({}, 0, 10, {
      allowSlowQueryFallback: true
    });

    expect(resp).toEqual(expected);
    expect(executeResourcesQuery).toHaveBeenCalledTimes(2);
    expect(executeResourcesQuery).toHaveBeenNthCalledWith(
      2,
      (manager.system as any).slowDatabase,
      expect.any(Array),
      0,
      10,
      '{}',
      'slow database'
    );
    expect(slowQueryConnection.unsafe).toHaveBeenCalledTimes(2);
  });

  it('rejects immediately when the slow lane is already busy', async () => {
    const { manager } = createManager();

    (manager.system as any).slowDatabase = {};
    (manager.system as any).slowQueryConnection = {
      unsafe: vi.fn()
    };
    (manager as any).slowQuerying = true;

    await expect((manager as any).findFromSlowDatabase([], 0, 10, '{}')).rejects.toBeInstanceOf(
      ResourcesSlowQueryBusyError
    );
  });
});

describe('resources notifications', () => {
  it('removes stale cached resources and reloads live roots for updated/detached ids', async () => {
    const { manager } = createManager();
    const task = new Task(manager, 'task', {});

    task.ok = true;
    task.resources = [createResource(1), createResource(2), createResource(4)];
    task.prefetchCount = task.resources.length;

    (manager.tasks as Map<string, Task>).set(task.key, task);
    (manager.findFromRedis as any).clear = vi.fn();
    (manager.findFromAccurateQuery as any).clear = vi.fn();
    (manager.system as any).database = {
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            orderBy: vi.fn(async () => [createResource(3), createResource(1)])
          }))
        }))
      }))
    };

    await manager.onNotifications({
      resources: {
        inserted: [],
        updated: [
          {
            id: 1,
            provider: 'dmhy',
            providerId: '1',
            title: 'resource-1'
          }
        ],
        deleted: [2]
      },
      duplicated: {
        attached: [4],
        detached: [3]
      }
    });

    expect(task.resources.map((resource) => resource.id)).toEqual([3, 1]);
  });
});

it('isolates cleared prefetch completions and does not unregister replacement work', async () => {
  const { task, findFromRedis } = createTask(0);
  const old = Promise.withResolvers<DatabaseResource[]>();
  const fresh = Promise.withResolvers<DatabaseResource[]>();
  findFromRedis
    .mockImplementationOnce(() => old.promise)
    .mockImplementationOnce(() => fresh.promise);
  const first = task.prefetch(0, 10);
  task.clear();
  const next = task.prefetch(0, 10);
  old.resolve([createResource(1)]);
  await expect(first).rejects.toThrow('invalidated');
  expect(task.resources).toEqual([]);
  const joined = task.prefetch(0, 10);
  fresh.resolve([createResource(2)]);
  await Promise.all([next, joined]);
  expect(findFromRedis).toHaveBeenCalledTimes(2);
  expect(task.resources.map((r) => r.id)).toEqual([2]);
});

it.each(['findFromRedis', 'findFromAccurateQuery'])(
  'retries %s after a transient database failure',
  async (path) => {
    const { manager } = createManager(false);
    const database = vi
      .spyOn(manager, 'findFromDatabase')
      .mockRejectedValueOnce(new ResourcesSlowQueryBusyError())
      .mockResolvedValue([]);
    await expect(manager[path]({}, 0, 10)).rejects.toThrow('busy');
    await expect(manager[path]({}, 0, 10)).resolves.toEqual([]);
    expect(database).toHaveBeenCalledTimes(2);
  }
);

it('resets the slow lane even if unlocking fails, allowing subsequent requests', async () => {
  const { manager } = createManager();
  manager.system.slowDatabase = {};
  manager.system.slowQueryConnection = {};
  vi.spyOn(manager, 'tryAcquireSlowQueryLock').mockResolvedValue(true);
  vi.spyOn(manager, 'releaseSlowQueryLock')
    .mockRejectedValueOnce(new Error('unlock failed'))
    .mockResolvedValue(undefined);
  vi.spyOn(manager, 'executeResourcesQuery').mockResolvedValue([]);
  await expect(manager.findFromSlowDatabase([], 0, 10, '{}')).rejects.toThrow('unlock failed');
  expect(manager.slowQuerying).toBe(false);
  await expect(manager.findFromSlowDatabase([], 0, 10, '{}')).resolves.toEqual([]);
});
