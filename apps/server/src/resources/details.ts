import type { ConsolaInstance } from 'consola';

import { and, eq, inArray } from 'drizzle-orm';

import {
  type ProviderType,
  type ScrapedResourceDetail,
  type Jsonify,
  type Resource
} from '@animegarden/client';
import { splitOnce } from '@animegarden/shared';

import type { System } from '../system/index.ts';
import type { Detail } from '../schema/index.ts';

import { details } from '../schema/details.ts';
import { resources } from '../schema/resources.ts';
import { ScraperProviders } from '../providers/index.ts';
import { nextTick } from '../utils/timer.ts';
import { retryDatabaseFn } from '../utils/database.ts';
import { DETAIL_EXPIRE } from '../constants.ts';

import type { DatabaseResource } from './types.ts';

import { RESOURCE_SELECTOR } from './query.ts';
import { compareInfoHashMatches, getMagnetVariants } from './duplicates.ts';

type RedisCache = {
  resource: DatabaseResource;
  detail: Detail;
  isDeleted: boolean;
  duplicatedId: number | undefined;
};

export interface GetResourceDetailOptions {
  force?: boolean;

  /** Database snapshot used to verify torrent identity and override stale cached flags. */
  resourceSnapshot?: Pick<
    DatabaseResource,
    'id' | 'magnet' | 'isDeleted' | 'duplicatedId' | 'isDetailHidden'
  >;
}

export class DetailsManager {
  private readonly system: System;

  private readonly logger: ConsolaInstance;

  public constructor(system: System, logger: ConsolaInstance) {
    this.system = system;
    this.logger = logger.withTag('details');
  }

  public async initialize() {}

  public async getByProviderId(
    provider: ProviderType,
    providerId: string,
    scraper: () => Promise<ScrapedResourceDetail | undefined>,
    options: GetResourceDetailOptions = {}
  ) {
    const { query } = this.system.modules.resources;

    // A provider can replace a torrent after the caller reads the resource.
    const snapshot = options.resourceSnapshot;
    const matchesSnapshot = (row: DatabaseResource) =>
      !snapshot || (row.id === snapshot.id && row.magnet === snapshot.magnet);

    // 1. Get from redis
    if (!options.force) {
      const cache = await this.getByProviderIdFromRedis(provider, providerId);
      if (cache && matchesSnapshot(cache.resource)) {
        const resource = await query.transform(cache.resource);

        return {
          resource: snapshot ? { ...resource, isDetailHidden: snapshot.isDetailHidden } : resource,
          detail: cache.detail,
          isDeleted: snapshot ? snapshot.isDeleted : cache.isDeleted,
          duplicatedId: snapshot ? snapshot.duplicatedId : (cache.duplicatedId ?? null)
        };
      }
    }

    // 2. Get resource from database
    const resp1 = await this.system.database
      .select(RESOURCE_SELECTOR)
      .from(resources)
      .where(and(eq(resources.provider, provider), eq(resources.providerId, providerId)));

    const found = resp1[0];
    if (!found || !matchesSnapshot(found)) {
      return {
        resource: undefined,
        detail: undefined,
        isDeleted: false,
        duplicatedId: undefined
      };
    }

    const resource = await query.transform(found);

    // 3. Get detail from database
    const resp2 = await this.system.database.select().from(details).where(eq(details.id, found.id));
    const detail = resp2[0];
    if (
      options.force ||
      found.isDeleted ||
      !detail ||
      new Date().getTime() - detail.fetchedAt.getTime() > DETAIL_EXPIRE * 1000
    ) {
      this.logger.info(`Start fetching resource detail of ${provider}:${providerId}`);

      // 4. Fetch detail
      try {
        const scraped = await scraper();

        if (scraped) {
          const detail = await this.insertDetail(found, scraped);

          if (detail) {
            this.logger.success(`Finish fetching resource detail of ${provider}:${providerId}`);

            // Fix resource
            const fixing = this.fixResourceWithDetail(provider, found, resource, scraped).catch(
              (error) => {
                this.logger.warn(`Fail fixing resource detail of ${provider}:${providerId}`);
                this.logger.error(error);
              }
            );
            if (options.force) {
              await fixing;
            } else {
              void fixing;
            }

            return {
              resource,
              detail,
              isDeleted: found.isDeleted,
              duplicatedId: found.duplicatedId
            };
          }
        }
      } catch (error) {
        this.logger.warn(`Fail fetching resource detail of ${provider}:${providerId}`);
        this.logger.error(error);
      }

      return {
        resource,
        detail: undefined,
        isDeleted: found.isDeleted,
        duplicatedId: found.duplicatedId
      };
    } else {
      return {
        resource,
        detail,
        isDeleted: found.isDeleted,
        duplicatedId: found.duplicatedId
      };
    }
  }

  /** Refetches one provider detail even when its database or Redis cache is still fresh. */
  public async forceRefreshByProviderId(provider: ProviderType, providerId: string) {
    const providerInstance = ScraperProviders.get(provider);
    if (!providerInstance) return false;

    const detailURL = await providerInstance.getDetailURL(this.system, providerId);
    if (!detailURL) return false;

    const result = await this.getByProviderId(
      providerInstance.name,
      detailURL.providerId,
      () => providerInstance.fetchResourceDetail(this.system, detailURL.href),
      { force: true }
    );
    return result.detail !== undefined;
  }

  /** Resolves all exact BTIH matches, then loads only the preferred provider's detail. */
  public async getByInfoHash(infoHash: string) {
    const magnets = getMagnetVariants(infoHash);
    if (!magnets.length) {
      return {
        resource: undefined,
        detail: undefined,
        isDeleted: false,
        duplicatedId: undefined
      };
    }

    // Keep the indexed magnet column untouched and restrict selection to this BTIH.
    const candidates = await this.system.database
      .select({
        id: resources.id,
        provider: resources.provider,
        providerId: resources.providerId,
        href: resources.href,
        createdAt: resources.createdAt,
        isDeleted: resources.isDeleted,
        duplicatedId: resources.duplicatedId,
        isDetailHidden: resources.isDetailHidden,
        magnet: resources.magnet
      })
      .from(resources)
      .where(inArray(resources.magnet, magnets));

    const [found] = candidates.sort(compareInfoHashMatches);
    if (!found) {
      return {
        resource: undefined,
        detail: undefined,
        isDeleted: false,
        duplicatedId: undefined
      };
    }

    const provider = found.provider;
    const providerInstance = ScraperProviders.get(provider);

    return await this.getByProviderId(
      provider,
      found.providerId,
      async () => providerInstance?.fetchResourceDetail(this.system, found.href),
      { resourceSnapshot: found }
    );
  }

  private async fixResourceWithDetail(
    provider: ProviderType,
    found: DatabaseResource,
    resource: Jsonify<Resource>,
    scraped: ScrapedResourceDetail
  ) {
    // @hack 修复老数据缺失的 magnet
    if (!resource.magnet) {
      const magnetFull = scraped.magnets.find((m) => m.url.startsWith('magnet:'));
      const [magnet, tracker] = splitOnce(magnetFull?.url || '', '&');
      if (magnet && tracker) {
        const id = resource.id;
        resource.magnet = magnet;
        resource.tracker = tracker;

        // 更新 db
        nextTick().then(async () => {
          await retryDatabaseFn(
            async () => {
              await this.system.database
                .update(resources)
                .set({ magnet, tracker })
                .where(eq(resources.id, id));
            },
            { count: 5 }
          ).catch(() => {});
        });
      }
    }

    // @hack 修复缺失的字幕组头像
    if (resource.publisher && !resource.publisher?.avatar && scraped.publisher?.avatar) {
      const publisher = scraped.publisher;
      await this.system.modules.users.insertUsers([
        {
          provider: provider,
          providerId: publisher.id,
          name: publisher.name,
          avatar: publisher.avatar,
          usedAt: new Date(scraped.createdAt)
        }
      ]);
    }
    if (resource.fansub && !resource.fansub?.avatar && scraped.fansub?.avatar) {
      const fansub = scraped.fansub;
      await this.system.modules.teams.insertTeams([
        {
          provider: provider,
          providerId: fansub.id,
          name: fansub.name,
          avatar: fansub.avatar,
          usedAt: new Date(scraped.createdAt)
        }
      ]);
    }

    const publisher = this.system.modules.users.getByName(resource.publisher.name);
    const fansub = resource.fansub
      ? this.system.modules.teams.getByName(resource.fansub.name)
      : undefined;

    // 更新资源信息
    await this.system.modules.resources.updateResource({
      provider: found.provider,
      providerId: found.providerId,
      title: found.title,
      href: found.href,
      type: found.type,
      magnet: found.magnet,
      tracker: found.tracker,
      size: found.size,
      createdAt: new Date(found.createdAt),
      publisher: publisher
        ? {
            providerId: undefined,
            name: publisher?.name,
            avatar: publisher?.avatar || undefined
          }
        : undefined,
      fansub: fansub
        ? {
            providerId: undefined,
            name: fansub?.name,
            avatar: fansub?.avatar || undefined
          }
        : undefined,
      isDeleted: false
    });
  }

  public async insertDetail(resource: DatabaseResource, scraped: ScrapedResourceDetail) {
    const detail: Detail = {
      id: resource.id,
      description: scraped.description,
      magnets: scraped.magnets,
      files: scraped.files,
      hasMoreFiles: scraped.hasMoreFiles,
      fetchedAt: new Date()
    };

    const resp = await retryDatabaseFn(
      () =>
        this.system.database
          .insert(details)
          .values(detail)
          .onConflictDoNothing()
          .returning({ id: details.id }),
      { count: 5 }
    ).catch(() => undefined);
    if (resp) {
      if (resp.length === 0) {
        await retryDatabaseFn(
          () =>
            this.system.database
              .update(details)
              .set({
                description: detail.description,
                magnets: detail.magnets,
                files: detail.files,
                hasMoreFiles: detail.hasMoreFiles,
                fetchedAt: detail.fetchedAt
              })
              .where(eq(details.id, resource.id))
              .returning({ id: details.id }),
          { count: 5 }
        ).catch(() => undefined);
      }

      await this.updateRedisCache(
        resource.provider as ProviderType,
        resource.providerId,
        {
          resource,
          detail,
          isDeleted: resource.isDeleted ?? false,
          duplicatedId: resource.duplicatedId ?? undefined
        },
        DETAIL_EXPIRE
      );

      return detail;
    } else {
      return undefined;
    }
  }

  private async getByProviderIdFromRedis(
    provider: ProviderType,
    providerId: string
  ): Promise<RedisCache | undefined> {
    const redis = this.system.publisherRedis;
    if (!redis) return undefined;
    try {
      const key = `details:${provider}:${providerId}`;
      const resp = await redis.get(key);
      if (resp) {
        const json = JSON.parse(resp) as RedisCache;
        json.resource.createdAt = new Date(json.resource.createdAt);
        json.resource.fetchedAt = new Date(json.resource.fetchedAt);
        json.detail.fetchedAt = new Date(json.detail.fetchedAt);
        return json;
      } else {
        return undefined;
      }
    } catch {
      return undefined;
    }
  }

  private async updateRedisCache(
    provider: ProviderType,
    providerId: string,
    cache: RedisCache,
    ttl?: number
  ) {
    const redis = this.system.publisherRedis;
    if (!redis) return undefined;

    const key = `details:${provider}:${providerId}`;
    try {
      // @ts-ignore
      cache.detail.fetchedAt = cache.detail.fetchedAt.toISOString();
      const value = JSON.stringify(cache);
      if (ttl) {
        return await redis.set(key, value, 'EX', ttl);
      } else {
        return await redis.set(key, value);
      }
    } catch {
      return undefined;
    }
  }

  /** Deletes one shared Redis detail cache without affecting the route-level memo cache. */
  public async deleteRedisCache(provider: ProviderType, providerId: string) {
    const redis = this.system.publisherRedis;
    if (!redis) return;

    try {
      await redis.del(`details:${provider}:${providerId}`);
    } catch (error) {
      this.logger.warn(`Failed deleting detail cache of ${provider}:${providerId}`);
      this.logger.error(error);
    }
  }
}
