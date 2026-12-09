import type { Redis } from 'ioredis';
import type { ConsolaInstance } from 'consola';

import { hash } from 'ohash';
import {
  type SQLWrapper,
  sql,
  and,
  or,
  eq,
  gte,
  lte,
  isNull,
  desc,
  ilike,
  notIlike,
  inArray,
  notInArray
} from 'drizzle-orm';

import {
  type Jsonify,
  type ProviderType,
  type Resource,
  type ResolvedFilterOptions,
  type ResolvedPaginationOptions,
  normalizeTitle,
  transformResourceHref
} from '@animegarden/client';
import { removePunctuations } from '@animegarden/shared';

import type { Database } from '../connect/database.ts';
import type { System, Notification } from '../system/index.ts';

import { resources } from '../schema/resources.ts';
import { memo, jieba, nextTick } from '../utils/index.ts';
import { isDatabaseStatementTimeoutError, retryDatabaseFn } from '../utils/database.ts';
import {
  MAX_RESOURCES_TASK_COUNT,
  RESOURCES_TASK_PREFETCH_COUNT,
  RESOURCES_TASK_PREFETCH_MAX_COUNT
} from '../constants.ts';
import { ResourcesSlowQueryBusyError, ResourcesSlowQueryTimeoutError } from '../error.ts';

import type { DatabaseResource, RedisQueryResource, DatabaseFilterOptions } from './types.ts';

import { transformDatabaseUser } from './transform.ts';
import { TitlePool, MagnetPool, TrackerPool } from './pool.ts';
import { BANGUMI_BANNED_FANSUBS, BANGUMI_BANNED_PUBLISHERS, buildFilterConds } from './filter.ts';

export type FoundResource = Omit<
  Jsonify<Resource<{ tracker: true; metadata: true }>>,
  'metadata'
> & {
  /** Internal resource responses may carry Web detail visibility. */
  isDetailHidden?: boolean;
  metadata: DatabaseResource['metadata'];
};

export const RESOURCE_SELECTOR = {
  id: resources.id,
  provider: resources.provider,
  providerId: resources.providerId,
  title: resources.title,
  href: resources.href,
  type: resources.type,
  magnet: resources.magnet,
  tracker: resources.tracker,
  size: resources.size,
  createdAt: resources.createdAt,
  fetchedAt: resources.fetchedAt,
  publisherId: resources.publisherId,
  fansubId: resources.fansubId,
  subjectId: resources.subjectId,
  isDetailHidden: resources.isDetailHidden,
  isDeleted: resources.isDeleted,
  duplicatedId: resources.duplicatedId,
  metadata: resources.metadata
};

const RESOURCES_SLOW_QUERY_LOCK_NAMESPACE = 9_201;
const RESOURCES_SLOW_QUERY_LOCK_KEY = 1;

const REDIS_QUERY_TIMEOUT_MS = 500;
const REDIS_QUERY_COOLDOWN_MS = 30_000;

export class QueryManager {
  public readonly system: System;

  private readonly logger: ConsolaInstance;

  private readonly tasks: Map<string, Task> = new Map();

  private readonly downgrade: Set<string> = new Set();

  private readonly resources: Map<ProviderType, Map<string, DatabaseResource>> = new Map();

  /** Guards the slow database lane against concurrent queries within this QueryManager. */
  private slowQuerying = false;

  /**
   * Unix time in milliseconds until which this QueryManager skips Redis query cache reads and writes.
   * Zero means no cooldown.
   */
  private redisQueryDisabledUntil = 0;

  public constructor(system: System, logger: ConsolaInstance) {
    this.system = system;
    this.logger = logger.withTag('query');
  }

  public async initialize() {
    if (this.system.options.profile !== 'cron') {
      this.find(
        {
          preset: 'bangumi',
          types: ['动画']
        },
        { page: 1, pageSize: 100 }
      );
    }

    // LRU 垃圾回收, 每小时 1 次
    {
      let ev: NodeJS.Timeout;
      let stopped = false;
      const TIMEOUT = 60 * 60 * 1000;
      const handler = async () => {
        try {
          await this.clearDeadTasks();
        } catch (error) {
          this.logger.error(error);
        } finally {
          if (!stopped) {
            ev = setTimeout(handler, TIMEOUT);
          }
        }
      };
      ev = setTimeout(handler, TIMEOUT);
      this.system.disposables.push(() => {
        stopped = true;
        clearTimeout(ev);
      });
    }

    // 垃圾回收
    {
      this.findFromRedis.startGC();
      this.findFromAccurateQuery.startGC();
      this.system.disposables.push(() => {
        this.findFromRedis.stopGC();
        this.findFromAccurateQuery.stopGC();
      });
    }

    // 清空字符串常量池
    {
      let ev: NodeJS.Timeout;
      let stopped = false;
      const TIMEOUT = 24 * 60 * 60 * 1000;
      const handler = async () => {
        try {
          TitlePool.clear();
          MagnetPool.clear();
          TrackerPool.clear();
        } catch (error) {
          this.logger.error(error);
        } finally {
          if (!stopped) {
            ev = setTimeout(handler, TIMEOUT);
          }
        }
      };
      ev = setTimeout(handler, TIMEOUT);
      this.system.disposables.push(() => {
        stopped = true;
        clearTimeout(ev);
      });
    }
  }

  public async find(filter: ResolvedFilterOptions, pagination: ResolvedPaginationOptions) {
    const dbOptions = this.normalizeDatabaseFilterOptions(filter);
    const { resources, hasMore } = await this.findFromTask(
      dbOptions,
      pagination.page,
      pagination.pageSize
    );

    const { users, teams } = this.system.modules;

    return {
      resources: await Promise.all(resources.map((r) => this.transform(r))),
      pagination: {
        page: pagination.page,
        pageSize: pagination.pageSize,
        complete: !hasMore
      },
      filter: {
        ...dbOptions,
        publishers: dbOptions.publishers?.map((p) => users.ids.get(p)?.name!),
        fansubs: dbOptions.fansubs?.map((p) => teams.ids.get(p)?.name!),
        before: dbOptions.before?.toISOString(),
        after: dbOptions.after?.toISOString(),
        subjects: dbOptions.subjects
      }
    };
  }

  /** Converts a database resource into the byte-based representation exposed to consumers. */
  public async transform(r: DatabaseResource): Promise<FoundResource> {
    const { users, teams } = this.system.modules;

    return {
      id: r.id,
      provider: r.provider,
      providerId: r.providerId,
      isDetailHidden: r.isDetailHidden ?? false,
      title: TitlePool.get(r.title),
      href: transformResourceHref(r.provider as ProviderType, r.href) ?? '',
      type: r.type,
      magnet: MagnetPool.get(r.magnet),
      tracker: TrackerPool.get(r.tracker),
      size: r.size * 1024,
      createdAt: r.createdAt.toISOString(),
      fetchedAt: r.fetchedAt.toISOString(),
      publisher: transformDatabaseUser(await users.getById(r.publisherId))!,
      fansub: r.fansubId ? transformDatabaseUser(await teams.getById(r.fansubId)) : undefined,
      subjectId: r.subjectId ?? undefined,
      metadata: r.metadata
    };
  }

  public async findFromTask(dbOptions: DatabaseFilterOptions, page: number, pageSize: number) {
    const fullKey = `${hash(dbOptions)}:${page}:${pageSize}`;

    if (!this.downgrade.has(fullKey)) {
      const { search, include, keywords, fansubs, publishers, types, subjects } = dbOptions;

      let task: Task;
      if (search && search.length > 0) {
        // 1. 搜索
        task = this.getTask({ search, exclude: dbOptions.exclude });
      } else if (include && include.length > 0) {
        // 2. 标题匹配
        task = this.getTask({ include, keywords, exclude: dbOptions.exclude });
      } else if (subjects && subjects.length > 0) {
        // 3. subject
        task = this.getTask({ subjects });
      } else if (types && types.length > 0) {
        // 4. 类型
        task = this.getTask({ types });
      } else if ((fansubs && fansubs.length > 0) || (publishers && publishers.length > 0)) {
        // 5. 字幕组匹配
        task = this.getTask({ fansubs, publishers });
      } else {
        // 6. 回退到直接缓存数据库
        task = this.getTask(dbOptions);
      }

      if (task) {
        const requiredCount = page * pageSize;

        while (true) {
          if (task.ok) {
            const cache = await task.fetch(dbOptions, page, pageSize);
            if (cache.ok) {
              return {
                resources: cache.resources,
                hasMore: cache.hasMore
              };
            }
            if (!task.canPrefetchMore()) {
              break;
            }
          }

          const cursor = task.prefetchCount;

          try {
            // 预取缓存
            await task.prefetch(cursor, requiredCount);
          } catch (error) {
            // 预取失败, 回退到 db
            this.logger.error(`Prefetch failed`, task.key, error);
            break;
          }

          const cache = await task.fetch(dbOptions, page, pageSize);
          if (cache.ok) {
            return {
              resources: cache.resources,
              hasMore: cache.hasMore
            };
          }
          if (!task.canPrefetchMore() || task.prefetchCount <= cursor) {
            break;
          }
        }
      }
    }

    // 回退到直接查数据库
    this.downgrade.add(fullKey);
    const resp = await this.findFromAccurateQuery(dbOptions, (page - 1) * pageSize, pageSize + 1);

    return {
      resources: resp.slice(0, pageSize),
      hasMore: resp.length > pageSize
    };
  }

  private getTask(options: DatabaseFilterOptions) {
    const key = hash(options);
    if (!this.tasks.has(key)) {
      const task = new Task(this, key, options);
      this.tasks.set(key, task);
    }
    const task = this.tasks.get(key)!.visit();
    return task;
  }

  private async clearDeadTasks() {
    let tasks = [...this.tasks.values()];

    // 1. 重试过期的缓存
    const now = new Date();
    for (const task of tasks) {
      const delta = now.getTime() - task.fetchedAt.getTime();
      if (delta > 2 * 60 * 60 * 1000) {
        this.deleteTask(task);
      }
    }

    // 2. 清理多余的缓存
    tasks = [...this.tasks.values()];
    if (tasks.length > MAX_RESOURCES_TASK_COUNT) {
      tasks.sort((lhs, rhs) => {
        if (lhs.visited.count !== rhs.visited.count) {
          return rhs.visited.count - lhs.visited.count;
        } else {
          return rhs.visited.last.getTime() - lhs.visited.last.getTime();
        }
      });
      for (let i = MAX_RESOURCES_TASK_COUNT; i < tasks.length; i++) {
        this.deleteTask(tasks[i]);
      }
    }

    // 3. 恢复 downgrade task
    this.downgrade.clear();
  }

  /** Deletes one live task and releases only intern entries still owned by its resource objects. */
  private deleteTask(task: Task) {
    // A stale task must not delete a newer task that already replaced the same key.
    if (this.tasks.get(task.key) !== task) {
      return false;
    }

    this.tasks.delete(task.key);
    for (const resource of task.resources) {
      const provider = resource.provider as ProviderType;
      const providerResources = this.resources.get(provider);

      // Another task may have interned a fresher object for this resource already.
      if (providerResources?.get(resource.providerId) === resource) {
        providerResources.delete(resource.providerId);
        if (providerResources.size === 0) {
          this.resources.delete(provider);
        }
      }
    }
    task.clear();
    return true;
  }

  private normalizeDatabaseFilterOptions(filter: ResolvedFilterOptions): DatabaseFilterOptions {
    const { users, teams } = this.system.modules;

    return {
      preset: filter.preset,
      provider: filter.provider,
      duplicate: filter.duplicate,
      publishers: filter.publishers
        ?.map((p) => users.getByName(p)?.id)
        .filter((p) => p !== undefined),
      fansubs: filter.fansubs?.map((p) => teams.getByName(p)?.id).filter((p) => p !== undefined),
      types: filter.types,
      before: filter.before,
      after: filter.after,
      subjects: filter.subjects,
      search:
        filter.search && filter.search.length > 0
          ? filter.search
              ?.map((t) => removePunctuations(t.trim()))
              ?.filter(Boolean)
              ?.map((t) => normalizeTitle(t).toLowerCase())
          : undefined,
      include:
        filter.include && filter.include.length > 0
          ? filter.include
              ?.map((t) => t.trim())
              ?.filter(Boolean)
              ?.map((t) => normalizeTitle(t).toLowerCase())
          : undefined,
      keywords:
        filter.keywords && filter.keywords.length > 0
          ? filter.keywords
              ?.map((t) => t.trim())
              ?.filter(Boolean)
              ?.map((t) => normalizeTitle(t).toLowerCase())
          : filter.keywords,
      exclude:
        filter.exclude && filter.exclude.length > 0
          ? filter.exclude
              ?.map((t) => t.trim())
              ?.filter(Boolean)
              ?.map((t) => normalizeTitle(t).toLowerCase())
          : undefined
    };
  }

  private findFromAccurateQuery = memo(
    async (filter: DatabaseFilterOptions, offset: number, limit: number) => {
      const cached = await this.readRedisQueryCache(filter, offset, limit);
      if (cached) {
        return cached;
      }

      const resp = await this.findFromDatabase(filter, offset, limit, {
        allowSlowQueryFallback: true
      });
      // Cache persistence must not delay a successful database response.
      void this.writeRedisQueryCache(filter, offset, limit, resp);
      return resp;
    },
    {
      getKey: (filter, offset, limit) => {
        return hash(filter) + ':' + offset + ':' + limit;
      },
      expirationTtl: 5 * 60 * 1000,
      maxSize: Math.round(MAX_RESOURCES_TASK_COUNT * 1.5),
      cacheErrors: false,
      autoStartGC: false
    }
  );

  public findFromRedis = memo(
    async (filter: DatabaseFilterOptions, offset: number, limit: number) => {
      const cached = await this.readRedisQueryCache(filter, offset, limit);
      if (cached) {
        return cached;
      }

      const resp = await this.findFromDatabase(filter, offset, limit);

      // Cache persistence must not delay a successful database response.
      void this.writeRedisQueryCache(filter, offset, limit, resp);

      return resp;
    },
    {
      getKey: (filter, offset, limit) => {
        return hash(filter) + ':' + offset + ':' + limit;
      },
      expirationTtl: 5 * 60 * 1000,
      maxSize: Math.round(MAX_RESOURCES_TASK_COUNT * 1.5),
      cacheErrors: false,
      autoStartGC: false
    }
  );

  /** Bounds cache latency and bypasses both reads and writes briefly after any cache failure. */
  private async runRedisQueryCache<T>(operation: (redis: Redis) => Promise<T>) {
    const redis = this.system.publisherRedis;
    if (!redis || redis.status !== 'ready' || Date.now() < this.redisQueryDisabledUntil) {
      return undefined;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Redis query cache timed out')),
          REDIS_QUERY_TIMEOUT_MS
        );
      });
      // The race also handles late command rejections after the timeout has won.
      return await Promise.race([operation(redis), timeout]);
    } catch (error) {
      const now = Date.now();
      if (now >= this.redisQueryDisabledUntil) {
        this.logger.warn('Redis query cache unavailable; bypassing for 30 seconds', error);
      }
      this.redisQueryDisabledUntil = now + REDIS_QUERY_COOLDOWN_MS;
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Reads shared query results, treating cache failures as misses. */
  private async readRedisQueryCache(filter: DatabaseFilterOptions, offset: number, limit: number) {
    return this.runRedisQueryCache(async (redis) => {
      const timestamp = this.system.modules.providers.timestamp.getTime().toString();
      const key = this.getRedisQueryCacheKey(filter, offset, limit, timestamp);
      const cached = await redis.get(key);
      if (cached) {
        this.logger.info(`Redis cache hit ${key}`);
        const parsed = JSON.parse(cached) as RedisQueryResource[];
        return this.hydrateResources(parsed);
      }
    });
  }

  /** Best-effort cache write; all failures are handled so callers can run it in the background. */
  private async writeRedisQueryCache(
    filter: DatabaseFilterOptions,
    offset: number,
    limit: number,
    resp: DatabaseResource[]
  ) {
    await this.runRedisQueryCache(async (redis) => {
      const timestamp = this.system.modules.providers.timestamp.getTime().toString();
      const key = this.getRedisQueryCacheKey(filter, offset, limit, timestamp);
      await redis.set(key, JSON.stringify(resp), 'EX', 5 * 60);
    });
  }

  private getRedisQueryCacheKey(
    filter: DatabaseFilterOptions,
    offset: number,
    limit: number,
    timestamp: string
  ) {
    return `animegarden:resources:query:${hash(filter)}:${timestamp}:${offset}:${limit}`;
  }

  private hydrateResources(resp: Array<DatabaseResource | RedisQueryResource>) {
    const normalized = resp.map((resource) => ({
      ...resource,
      createdAt: new Date(resource.createdAt),
      fetchedAt: new Date(resource.fetchedAt)
    })) as DatabaseResource[];

    for (const resource of normalized) {
      resource.title = TitlePool.get(resource.title);
      resource.magnet = MagnetPool.get(resource.magnet);
      resource.tracker = TrackerPool.get(resource.tracker);
    }

    const cacheResources = this.resources;

    return normalized.map((resource) => {
      const provider = resource.provider as ProviderType;
      const { providerId } = resource;
      const cache = cacheResources.get(provider)?.get(providerId);

      if (cache) {
        // Existing tasks share this object. Refresh its visibility from the row we just read.
        cache.isDetailHidden = resource.isDetailHidden ?? false;
        return cache;
      }

      if (!cacheResources.has(provider)) {
        cacheResources.set(provider, new Map());
      }
      cacheResources.get(provider)?.set(providerId, resource);
      return resource;
    });
  }

  public async findFromDatabase(
    filter: DatabaseFilterOptions,
    offset: number,
    limit: number,
    options: {
      allowSlowQueryFallback?: boolean;

      database?: Database;

      lane?: string;
    } = {}
  ) {
    const database = options.database ?? this.system.database;
    const lane = options.lane ?? 'database';
    const payload = JSON.stringify(filter);

    const {
      preset,
      provider,
      duplicate,
      fansubs,
      publishers,
      types,
      subjects,
      before,
      after,
      search,
      include,
      keywords,
      exclude
    } = filter;

    const conds: SQLWrapper[] = [eq(resources.isDeleted, false)];

    if (provider) {
      conds.push(eq(resources.provider, provider));
    }

    if (!duplicate) {
      conds.push(isNull(resources.duplicatedId));
    }

    if ((fansubs && fansubs.length > 0) || (publishers && publishers.length > 0)) {
      const subConds: SQLWrapper[] = [];

      if (fansubs) {
        if (fansubs.length === 1) {
          subConds.push(eq(resources.fansubId, fansubs[0]));
        } else {
          subConds.push(inArray(resources.fansubId, fansubs));
        }
      }

      if (publishers) {
        if (publishers.length === 1) {
          subConds.push(eq(resources.publisherId, publishers[0]));
        } else {
          subConds.push(inArray(resources.publisherId, publishers));
        }
      }

      if (subConds.length === 1) {
        conds.push(subConds[0]);
      } else if (subConds.length > 1) {
        conds.push(or(...subConds)!);
      }
    }

    if (types && types.length > 0) {
      if (types.length === 1) {
        conds.push(eq(resources.type, types[0]));
      } else {
        conds.push(inArray(resources.type, types));
      }
    }

    if (subjects && subjects.length > 0) {
      if (subjects.length === 1) {
        conds.push(eq(resources.subjectId, subjects[0]));
      } else {
        conds.push(inArray(resources.subjectId, subjects));
      }
    }

    if (before) {
      conds.push(lte(resources.createdAt, before));
    }

    if (after) {
      conds.push(gte(resources.createdAt, after));
    }

    if (search && search.length > 0) {
      const cutted = search.map((t) =>
        jieba
          .cut(t, false)
          .map((t) => t.trim())
          .filter(Boolean)
      );
      const tsquery = cutted.flat().join(' & ');
      conds.push(sql`(${resources.titleSearch} @@ to_tsquery('simple', ${tsquery}))`);
    }

    if (include && include.length > 0) {
      if (include.length === 1) {
        conds.push(ilike(resources.titleAlt, `%${include[0]}%`));
      } else {
        const ic = or(...include.map((i) => ilike(resources.titleAlt, `%${i}%`)));
        ic && conds.push(ic);
      }
    }

    if (keywords && keywords.length > 0) {
      conds.push(...keywords.map((i) => ilike(resources.titleAlt, `%${i}%`)));
    }

    if (exclude && exclude.length > 0) {
      conds.push(...exclude.map((i) => notIlike(resources.titleAlt, `%${i}%`)));
    }

    // 支持 preset
    switch (preset) {
      case 'bangumi': {
        const bannedPublishers = BANGUMI_BANNED_PUBLISHERS.map(
          (name) => this.system.modules.users.getByName(name)?.id
        ).filter((id) => id !== undefined);
        if (bannedPublishers.length > 0) {
          conds.push(notInArray(resources.publisherId, bannedPublishers));
        }

        const bannedFansubs = BANGUMI_BANNED_FANSUBS.map(
          (name) => this.system.modules.teams.getByName(name)?.id
        ).filter((id) => id !== undefined);
        if (bannedFansubs.length > 0) {
          conds.push(notInArray(resources.fansubId, bannedFansubs));
        }
        break;
      }
    }

    try {
      return await this.executeResourcesQuery(database, conds, offset, limit, payload, lane);
    } catch (error) {
      if (
        options.allowSlowQueryFallback &&
        database === this.system.database &&
        this.system.slowDatabase &&
        this.system.slowQueryConnection &&
        isDatabaseStatementTimeoutError(error)
      ) {
        this.logger.warn(
          `Resources query timed out on default database lane, retrying with extended timeout: ${payload} (offset: ${offset}, limit: ${limit})`
        );
        return await this.findFromSlowDatabase(conds, offset, limit, payload);
      }

      throw error;
    }
  }

  private async executeResourcesQuery(
    database: Database,
    conds: SQLWrapper[],
    offset: number,
    limit: number,
    payload: string,
    lane: string
  ) {
    const now = performance.now();

    this.logger.info(
      `Start executing resources query on ${lane}: ${payload} (offset: ${offset}, limit: ${limit})`
    );

    const resp = await retryDatabaseFn(
      () =>
        database
          .select(RESOURCE_SELECTOR)
          .from(resources)
          .where(and(...conds))
          .orderBy(desc(resources.createdAt))
          .offset(offset)
          .limit(limit),
      { count: 5 }
    );

    const internedResp = this.hydrateResources(resp);
    const end = performance.now();

    this.logger.info(
      `Finish selecting ${internedResp.length} resources in ${Math.floor(end - now)} ms from ${lane}: ${payload} (offset: ${offset}, limit: ${limit})`
    );

    return internedResp;
  }

  private async findFromSlowDatabase(
    conds: SQLWrapper[],
    offset: number,
    limit: number,
    payload: string
  ) {
    if (!this.system.slowDatabase || !this.system.slowQueryConnection) {
      throw new ResourcesSlowQueryTimeoutError();
    }

    if (this.slowQuerying) {
      throw new ResourcesSlowQueryBusyError();
    }

    let locked = false;
    this.slowQuerying = true;

    try {
      locked = await this.tryAcquireSlowQueryLock();
      if (!locked) {
        throw new ResourcesSlowQueryBusyError();
      }

      return await this.executeResourcesQuery(
        this.system.slowDatabase,
        conds,
        offset,
        limit,
        payload,
        'slow database'
      );
    } catch (error) {
      if (isDatabaseStatementTimeoutError(error)) {
        throw new ResourcesSlowQueryTimeoutError();
      }

      throw error;
    } finally {
      try {
        if (locked) {
          await this.releaseSlowQueryLock();
        }
      } finally {
        // Unlock errors must not leave this process permanently busy.
        this.slowQuerying = false;
      }
    }
  }

  private async tryAcquireSlowQueryLock() {
    const resp = (await this.system.slowQueryConnection!.unsafe(
      'SELECT pg_try_advisory_lock($1, $2) AS locked',
      [RESOURCES_SLOW_QUERY_LOCK_NAMESPACE, RESOURCES_SLOW_QUERY_LOCK_KEY]
    )) as Array<{ locked?: boolean }>;

    return resp[0]?.locked === true;
  }

  private async releaseSlowQueryLock() {
    await this.system.slowQueryConnection!.unsafe('SELECT pg_advisory_unlock($1, $2)', [
      RESOURCES_SLOW_QUERY_LOCK_NAMESPACE,
      RESOURCES_SLOW_QUERY_LOCK_KEY
    ]);
  }

  public async onNotifications(notification: Notification) {
    this.findFromRedis.clear();
    this.findFromAccurateQuery.clear();

    const removed = new Set([
      ...notification.resources.deleted,
      ...notification.resources.updated.map((resource) => resource.id),
      ...notification.duplicated.attached
    ]);

    const notified = [
      ...notification.resources.inserted.map((r) => r.id),
      ...notification.resources.updated.map((resource) => resource.id),
      ...notification.duplicated.detached
    ];

    const resp =
      notified.length > 0
        ? await retryDatabaseFn(
            () =>
              this.system.database
                .select(RESOURCE_SELECTOR)
                .from(resources)
                .where(
                  and(
                    eq(resources.isDeleted, false),
                    isNull(resources.duplicatedId),
                    inArray(resources.id, notified)
                  )
                )
                .orderBy(desc(resources.createdAt)),
            { count: 5 }
          )
        : [];

    this.logger.info(`Notified ${resp.length} new resources`);

    const tasks = [...this.tasks.values()];
    for (const task of tasks) {
      if (!task.ok) continue;
      if (!this.tasks.has(task.key)) continue;

      if (task.options.search) {
        // 搜索任务不缓存, 强制清除
        task.clear();
      } else {
        // Remove resources
        const realRemoved = removed.size > 0 ? task.removeResources(removed) : [];
        for (const r of realRemoved) {
          this.resources.get(r.provider as ProviderType)?.delete(r.providerId);
        }

        // Insert resources
        resp.length > 0 && task.insertResources(resp);
      }
      await nextTick();
    }
  }
}

export class Task {
  private readonly query: QueryManager;

  private readonly prefetching: Map<number, Promise<void>> = new Map();

  private prefetchLimited = false;

  private generation = 0;

  public readonly key: string;

  public readonly options: DatabaseFilterOptions;

  public readonly conds: Array<(r: DatabaseResource) => boolean>;

  public readonly visited = { count: 0, last: new Date() };

  public fetchedAt: Date = new Date();

  public prefetchCount = 0;

  public ok = false;

  public resources: DatabaseResource[] = [];

  public hasMore = false;

  public constructor(query: QueryManager, key: string, options: DatabaseFilterOptions) {
    this.query = query;
    this.key = key;
    this.options = options;
    this.conds = buildFilterConds(query.system, options);
  }

  public visit() {
    this.visited.count += 1;
    this.visited.last = new Date();
    return this;
  }

  public clear() {
    this.generation++;
    this.prefetching.clear();
    this.prefetchLimited = false;
    this.prefetchCount = 0;
    this.ok = false;
    this.resources = [];
    this.hasMore = false;
    return this;
  }

  public canPrefetchMore() {
    return this.hasMore && !this.prefetchLimited;
  }

  private syncPrefetchState() {
    this.prefetchCount = this.resources.length;
    this.prefetchLimited = this.hasMore && this.prefetchCount >= RESOURCES_TASK_PREFETCH_MAX_COUNT;
  }

  public async prefetch(cursor: number, requiredCount: number) {
    const nextCursor = Math.max(0, Math.min(cursor, this.prefetchCount));

    if (nextCursor < this.prefetchCount) {
      return;
    }

    if (this.prefetchLimited || (!this.hasMore && this.ok)) {
      return;
    }

    const pending = this.prefetching.get(nextCursor);
    if (pending) {
      await pending;
      return;
    }

    const generation = this.generation;
    const prefetching = (async () => {
      const rest = RESOURCES_TASK_PREFETCH_MAX_COUNT - nextCursor;
      if (rest <= 0) {
        this.prefetchLimited = this.hasMore;
        return;
      }

      const prefetchCount = Math.min(this.getPrefetchCount(requiredCount), rest);
      const resp = await this.query.findFromRedis(this.options, nextCursor, prefetchCount + 1);
      // Clear invalidates work already sent to the database or Redis.
      if (generation !== this.generation) throw new Error('Task invalidated during prefetch');
      const hasMore = resp.length > prefetchCount;
      const fetched = hasMore ? resp.slice(0, prefetchCount) : resp;

      if (nextCursor === 0) {
        this.resources = fetched;
      } else {
        this.resources.push(...fetched);
      }

      this.hasMore = hasMore;
      this.syncPrefetchState();
      this.fetchedAt = new Date();
      this.ok = true;
    })().finally(() => {
      if (this.prefetching.get(nextCursor) === prefetching) this.prefetching.delete(nextCursor);
    });

    this.prefetching.set(nextCursor, prefetching);
    await prefetching;
  }

  private getPrefetchCount(requiredCount: number) {
    const normalizedCount = Math.max(1, Math.min(requiredCount, RESOURCES_TASK_PREFETCH_COUNT));

    let multiplier = 3;
    if (this.options.search && this.options.search.length > 0) {
      multiplier = 2;
    } else if (
      (this.options.include && this.options.include.length > 0) ||
      (this.options.keywords && this.options.keywords.length > 0) ||
      (this.options.exclude && this.options.exclude.length > 0)
    ) {
      multiplier = 4;
    }

    return Math.min(Math.max(normalizedCount * multiplier, 30), RESOURCES_TASK_PREFETCH_COUNT);
  }

  public async fetch(options: DatabaseFilterOptions, page: number, pageSize: number) {
    const conds = buildFilterConds(this.query.system, options);

    let cursor = 0;
    let matched = 0;
    const slice: DatabaseResource[] = [];

    for (; cursor < this.resources.length; cursor++) {
      const res = this.resources[cursor];
      const ok = conds.every((c) => c(res));
      if (ok) {
        if ((page - 1) * pageSize <= matched && matched < page * pageSize) {
          slice.push(res);
        }
        matched++;
        if (matched >= page * pageSize) {
          break;
        }
      }
    }

    const hasMore = matched >= page * pageSize || this.hasMore;
    const ok = slice.length >= pageSize || !hasMore;

    return {
      ok,
      resources: slice,
      hasMore
    };
  }

  public insertResources(resp: DatabaseResource[]) {
    const visited = new Set(this.resources.map((r) => r.id));
    let changed = false;
    for (const r of resp) {
      if (!visited.has(r.id) && this.conds.every((c) => c(r))) {
        changed = true;
        visited.add(r.id);
        this.resources.push(r);
      }
    }
    if (changed) {
      this.resources.sort((lhs, rhs) => rhs.createdAt.getTime() - lhs.createdAt.getTime());
      this.syncPrefetchState();
    }
  }

  public removeResources(removed: Set<number>) {
    const realRemoved: DatabaseResource[] = [];
    this.resources = this.resources.filter((r) => {
      if (removed.has(r.id)) {
        realRemoved.push(r);
        return false;
      } else {
        return true;
      }
    });
    this.syncPrefetchState();
    return realRemoved;
  }
}
