import { and, desc, eq, inArray, lt, gt } from 'drizzle-orm';

import { type ProviderType, SupportProviders } from '@animegarden/client';
import { normalizeBtihToBase32, normalizeBtihToHex } from '@animegarden/shared';

import type { NotifiedResource, ResourcePatch } from '../system/types.ts';
import type { System, Notification } from '../system/index.ts';
import type { NewResource as NewDbResource } from '../schema/index.ts';
import type { TeamInfo, UserInfo } from '../users/types.ts';

import { Module } from '../system/module.ts';
import { retryDatabaseFn } from '../utils/database.ts';
import { resources as resourceSchema } from '../schema/resources.ts';

import type {
  NewResource,
  DuplicateMaintenanceResult,
  SyncDeletedResourcesResult as MarkDeletedResourcesResult,
  UpsertResourcesOptions,
  UpsertResourcesResult
} from './types.ts';

import type { FoundResource } from './query.ts';

import { DetailsManager } from './details.ts';
import { QueryManager, RESOURCE_SELECTOR } from './query.ts';
import { buildTitleSearchSql, transformNewResources } from './transform.ts';

export * from './types.ts';

const NOTIFIED_RESOURCE_SELECTOR = {
  id: resourceSchema.id,
  provider: resourceSchema.provider,
  providerId: resourceSchema.providerId,
  title: resourceSchema.title
} as const;

const UPSERT_RESOURCE_SELECTOR = {
  id: resourceSchema.id,
  provider: resourceSchema.provider,
  providerId: resourceSchema.providerId,
  title: resourceSchema.title,
  titleAlt: resourceSchema.titleAlt,
  href: resourceSchema.href,
  magnet: resourceSchema.magnet,
  tracker: resourceSchema.tracker,
  publisherId: resourceSchema.publisherId,
  fansubId: resourceSchema.fansubId,
  subjectId: resourceSchema.subjectId,
  isDeleted: resourceSchema.isDeleted
} as const;

const DUPLICATE_RESOURCE_SELECTOR = {
  id: resourceSchema.id,
  provider: resourceSchema.provider,
  magnet: resourceSchema.magnet,
  createdAt: resourceSchema.createdAt,
  duplicatedId: resourceSchema.duplicatedId,
  isDeleted: resourceSchema.isDeleted
} as const;

type ExistingUpsertResource = {
  id: number;
  provider: ProviderType;
  providerId: string;
  title: string;
  titleAlt: string;
  href: string;
  magnet: string;
  tracker: string;
  publisherId: number;
  fansubId: number | null;
  subjectId: number | null;
  isDeleted: boolean | null;
};

type DuplicateResource = {
  id: number;
  provider: ProviderType;
  magnet: string;
  createdAt: Date;
  duplicatedId: number | null;
  isDeleted: boolean | null;
};

function getResourceKey(resource: { provider: string; providerId: string }) {
  return `${resource.provider}:${resource.providerId}`;
}

/**
 * Determines whether an upsert should persist the newly matched subject id.
 * Existing bindings survive an unmatched re-index unless clearing is explicitly enabled.
 */
export function shouldOverwriteSubjectId(
  existingSubjectId: number | null,
  nextSubjectId: number | null | undefined,
  resetSubjectId = false
) {
  return (
    existingSubjectId !== nextSubjectId &&
    (nextSubjectId !== null && nextSubjectId !== undefined
      ? true
      : nextSubjectId === null && resetSubjectId)
  );
}

export class ResourcesModule extends Module<System['modules']> {
  public static name = 'resources';

  public readonly query: QueryManager;

  public readonly details: DetailsManager;

  public constructor(sys: System, name?: string) {
    super(sys, name || ResourcesModule.name);
    this.query = new QueryManager(sys, this.logger);
    this.details = new DetailsManager(sys, this.logger);
  }

  public async initialize() {
    this.logger.info('Initializing Resources module');
    await this.query.initialize();
    await this.details.initialize();
    this.logger.success('Initialize Resources module OK');
  }

  public async refresh(notification: Notification) {
    this.logger.info('Refreshing Resources module');
    await this.query.onNotifications(notification);
    this.logger.success('Refresh Resources module OK');
  }

  public async getResourcesByProviderId(provider: string, ids: string[]) {
    if (ids.length === 0) return [];

    return await this.database
      .select({ provider: resourceSchema.provider, providerId: resourceSchema.providerId })
      .from(resourceSchema)
      .where(
        and(
          eq(resourceSchema.provider, provider as ProviderType),
          inArray(resourceSchema.providerId, ids)
        )
      );
  }

  public async getResourcesByIds(...ids: number[]): Promise<FoundResource[]> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return [];

    const rows = await this.database
      .select(RESOURCE_SELECTOR)
      .from(resourceSchema)
      .where(inArray(resourceSchema.id, uniqueIds));

    const rowMap = new Map(
      await Promise.all(
        rows.map(async (resource) => [resource.id, await this.query.transform(resource)] as const)
      )
    );

    return ids.flatMap((id) => {
      const resource = rowMap.get(id);
      return resource ? [resource] : [];
    });
  }

  /** Read the resource detail fields exposed through the admin API. */
  public async getResourceDetail(provider: ProviderType, providerId: string) {
    const [current] = await this.database
      .select({ isDetailHidden: resourceSchema.isDetailHidden })
      .from(resourceSchema)
      .where(and(eq(resourceSchema.provider, provider), eq(resourceSchema.providerId, providerId)));
    return current;
  }

  /** Patch the resource detail fields and return their stored values. */
  public async patchResourceDetail(
    provider: ProviderType,
    providerId: string,
    patch: { isDetailHidden: boolean }
  ) {
    const [updated] = await this.database
      .update(resourceSchema)
      .set(patch)
      .where(and(eq(resourceSchema.provider, provider), eq(resourceSchema.providerId, providerId)))
      .returning({ isDetailHidden: resourceSchema.isDetailHidden });

    if (updated) await this.details.deleteRedisCache(provider, providerId);
    return updated;
  }

  /**
   * Manually replaces one resource's subject id without re-indexing any other resource fields.
   */
  public async patchResource(provider: ProviderType, providerId: string, patch: ResourcePatch) {
    const found = await retryDatabaseFn(
      () =>
        this.database
          .select({
            ...NOTIFIED_RESOURCE_SELECTOR,
            subjectId: resourceSchema.subjectId
          })
          .from(resourceSchema)
          .where(
            and(eq(resourceSchema.provider, provider), eq(resourceSchema.providerId, providerId))
          ),
      { count: 5 }
    );
    const current = found[0];
    if (!current) return undefined;

    if (patch.subjectId === undefined || current.subjectId === patch.subjectId) {
      return {
        changed: false,
        previous: {
          subjectId: current.subjectId
        },
        resource: {
          id: current.id,
          provider: current.provider,
          providerId: current.providerId,
          title: current.title,
          subjectId: current.subjectId
        }
      };
    }

    const updated = await retryDatabaseFn(
      () =>
        this.database
          .update(resourceSchema)
          .set({ subjectId: patch.subjectId })
          .where(eq(resourceSchema.id, current.id))
          .returning(NOTIFIED_RESOURCE_SELECTOR),
      { count: 5 }
    );
    const resource = updated[0];
    if (!resource) return undefined;

    return {
      changed: true,
      previous: {
        subjectId: current.subjectId
      },
      resource: {
        ...resource,
        subjectId: patch.subjectId
      }
    };
  }

  private async getExistingResources(resources: NewDbResource[]) {
    const grouped = new Map<ProviderType, string[]>();
    for (const resource of resources) {
      if (!grouped.has(resource.provider)) {
        grouped.set(resource.provider, []);
      }
      grouped.get(resource.provider)!.push(resource.providerId);
    }

    const resp: Map<string, ExistingUpsertResource> = new Map();

    for (const [provider, providerIds] of grouped) {
      if (providerIds.length === 0) continue;

      const rows = await this.database
        .select(UPSERT_RESOURCE_SELECTOR)
        .from(resourceSchema)
        .where(
          and(
            eq(resourceSchema.provider, provider),
            inArray(resourceSchema.providerId, [...new Set(providerIds)])
          )
        );
      for (const row of rows) {
        resp.set(getResourceKey(row), row);
      }
    }

    return resp;
  }

  public async upsertResources(
    resources: NewResource[],
    options: UpsertResourcesOptions = {}
  ): Promise<UpsertResourcesResult> {
    const deduped = [
      ...new Map(resources.map((resource) => [getResourceKey(resource), resource])).values()
    ];
    const errors: NewResource[] = [];

    if (deduped.length === 0) {
      return {
        inserted: [],
        updated: [],
        changed: [],
        errors
      };
    }

    this.logger.info(`Start upserting ${resources.length} resources`);

    await this.ensureParties(deduped);

    const transformed: NewDbResource[] = [];
    for (const resource of deduped) {
      const result = transformNewResources(this.system, resource, options);
      if (result.result) {
        transformed.push(result.result);
      } else {
        errors.push(resource);
      }
    }

    this.logger.success(
      `Finish transforming upserting ${transformed.length} resources, failed ${errors.length} resources`
    );

    if (transformed.length === 0) {
      return {
        inserted: [],
        updated: [],
        changed: [],
        errors
      };
    }

    const existing = await this.getExistingResources(transformed);

    const toInsert: NewDbResource[] = [];
    const toUpdate: Array<{
      resource: NewDbResource;
      existed: ExistingUpsertResource;
      set: Partial<typeof resourceSchema.$inferInsert>;
    }> = [];

    for (const resource of transformed) {
      const existed = existing.get(getResourceKey(resource));
      if (!existed) {
        toInsert.push(resource);
        continue;
      }

      {
        let changed = false;
        const set: Partial<typeof resourceSchema.$inferInsert> = {};

        if ((resource.isDeleted ?? false) !== existed.isDeleted) {
          changed = true;
          set.isDeleted = resource.isDeleted ?? false;
        }

        if (resource.href !== existed.href) {
          changed = true;
          set.href = resource.href;
        }

        if (resource.magnet !== existed.magnet) {
          changed = true;
          set.magnet = resource.magnet;
        }

        if (resource.tracker !== existed.tracker) {
          changed = true;
          set.tracker = resource.tracker;
        }

        if (
          shouldOverwriteSubjectId(existed.subjectId, resource.subjectId, options.resetSubjectId)
        ) {
          changed = true;
          set.subjectId = resource.subjectId;
        }

        if (resource.publisherId !== existed.publisherId) {
          changed = true;
          set.publisherId = resource.publisherId;
        }

        if (resource.fansubId !== existed.fansubId) {
          changed = true;
          set.fansubId = resource.fansubId;
        }

        if (resource.title !== existed.title || resource.titleAlt !== existed.titleAlt) {
          changed = true;
          set.title = resource.title;
          set.titleAlt = resource.titleAlt;
          // @ts-ignore
          set.titleSearch = buildTitleSearchSql(resource);
        }

        if (changed) {
          set.fetchedAt = resource.fetchedAt ?? new Date();
          toUpdate.push({
            resource,
            existed,
            set
          });
        }
      }
    }

    const inserted =
      toInsert.length > 0
        ? await retryDatabaseFn(
            () =>
              this.database
                .insert(resourceSchema)
                .values(
                  toInsert.map((resource) => ({
                    ...resource,
                    titleSearch: buildTitleSearchSql(resource)
                  }))
                )
                .onConflictDoNothing()
                .returning(NOTIFIED_RESOURCE_SELECTOR),
            { count: 5 }
          )
        : [];

    const updated: NotifiedResource[] = [];
    for (const item of toUpdate) {
      const resp = await retryDatabaseFn(
        () =>
          this.database
            .update(resourceSchema)
            .set(item.set)
            .where(
              and(
                eq(resourceSchema.provider, item.resource.provider),
                eq(resourceSchema.providerId, item.resource.providerId)
              )
            )
            .returning(NOTIFIED_RESOURCE_SELECTOR),
        { count: 5 }
      );

      if (resp[0]) {
        updated.push(resp[0]);
      }
    }

    this.logger.success(
      `Finish inserting ${inserted.length} resources, updating ${updated.length} resources, encountering ${errors.length} resources`
    );

    return {
      inserted,
      updated,
      changed: [
        ...inserted.map((resource) => resource.id),
        ...updated.map((resource) => resource.id)
      ],
      errors
    };
  }

  public async markDeletedResources(
    platform: ProviderType,
    resources: NewResource[]
  ): Promise<MarkDeletedResourcesResult> {
    if (resources.length === 0) {
      return {
        deleted: []
      };
    }

    const visited = new Set(resources.map((resource) => getResourceKey(resource)));
    const minCreatedAt = resources.reduce((acc, resource) => {
      return Math.min(acc, resource.createdAt.getTime());
    }, Number.MAX_SAFE_INTEGER);
    const maxCreatedAt = resources.reduce((acc, resource) => {
      return Math.max(acc, resource.createdAt.getTime());
    }, Number.MIN_SAFE_INTEGER);

    const stored = await retryDatabaseFn(
      () =>
        this.database
          .select(NOTIFIED_RESOURCE_SELECTOR)
          .from(resourceSchema)
          .where(
            and(
              eq(resourceSchema.provider, platform),
              eq(resourceSchema.isDeleted, false),
              gt(resourceSchema.createdAt, new Date(minCreatedAt)),
              lt(resourceSchema.createdAt, new Date(maxCreatedAt))
            )
          )
          .orderBy(desc(resourceSchema.createdAt)),
      { count: 5 }
    ).catch(() => []);

    const deleted = stored.filter((resource) => !visited.has(getResourceKey(resource)));
    if (deleted.length === 0) {
      return {
        deleted: []
      };
    }

    this.logger.info('Mark resources as deleted', deleted);

    const deletedIds = deleted.map((resource) => resource.id);
    const resp = await retryDatabaseFn(
      () =>
        this.database
          .update(resourceSchema)
          .set({ isDeleted: true })
          .where(inArray(resourceSchema.id, deletedIds))
          .returning(NOTIFIED_RESOURCE_SELECTOR),
      { count: 5 }
    ).catch(() => []);

    return {
      deleted: resp
    };
  }

  public async updateResource(resource: NewResource, fetchedAt?: Date) {
    const upsert = await this.upsertResources([{ ...resource, fetchedAt }], {
      indexSubject: true
    });

    const duplicated =
      upsert.changed.length > 0
        ? await this.maintainDuplicatedResources(upsert.changed)
        : { attached: [], detached: [] };

    return {
      inserted: upsert.inserted,
      updated: upsert.updated,
      duplicated
    };
  }

  public async maintainDuplicatedResources(changed: number[]): Promise<DuplicateMaintenanceResult> {
    if (changed.length === 0) {
      return {
        attached: [],
        detached: []
      };
    }

    const seeds = await retryDatabaseFn(
      () =>
        this.database
          .select(DUPLICATE_RESOURCE_SELECTOR)
          .from(resourceSchema)
          .where(inArray(resourceSchema.id, changed)),
      { count: 5 }
    );

    // magnet -> 2 magnet variants
    const magnets = new Map<string, string[]>();
    for (const seed of seeds) {
      if (!seed.magnet) continue;
      const variants = [normalizeBtihToHex(seed.magnet), normalizeBtihToBase32(seed.magnet)].filter(
        Boolean
      );
      if (variants.length === 2) {
        magnets.set(variants[0], variants);
      }
    }

    if (magnets.size === 0) {
      return {
        attached: [],
        detached: []
      };
    }

    this.logger.info(`Start maintaining ${changed.length} resources`);

    const attach = new Set<number>();
    const detach = new Set<number>();

    // Mark duplicated_id = null
    const winnerIds = new Set<number>();
    // Mark duplicated_id = key where id in value
    const loserIds = new Map<number, Set<number>>();

    for (const variants of magnets.values()) {
      const candidates = await retryDatabaseFn(
        () =>
          this.database
            .select(DUPLICATE_RESOURCE_SELECTOR)
            .from(resourceSchema)
            .where(
              and(eq(resourceSchema.isDeleted, false), inArray(resourceSchema.magnet, variants))
            ),
        { count: 5 }
      );

      if (candidates.length === 0) {
        continue;
      }

      candidates.sort((lhs: DuplicateResource, rhs: DuplicateResource) => {
        const providerPriority =
          SupportProviders.indexOf(lhs.provider) - SupportProviders.indexOf(rhs.provider);
        if (providerPriority !== 0) return providerPriority;

        const createdAt = lhs.createdAt.getTime() - rhs.createdAt.getTime();
        if (createdAt !== 0) return createdAt;

        return lhs.id - rhs.id;
      });

      const winner = candidates[0];

      for (const resource of candidates) {
        const nextDuplicatedId = resource.id === winner.id ? null : winner.id;
        const currentDuplicatedId = resource.duplicatedId ?? null;
        if (currentDuplicatedId === nextDuplicatedId) continue;

        if (nextDuplicatedId === null) {
          winnerIds.add(resource.id);
          if (currentDuplicatedId !== null) {
            detach.add(resource.id);
          }
        } else {
          if (!loserIds.has(nextDuplicatedId)) {
            loserIds.set(nextDuplicatedId, new Set());
          }
          loserIds.get(nextDuplicatedId)!.add(resource.id);
          if (currentDuplicatedId === null) {
            attach.add(resource.id);
          }
        }
      }
    }

    this.logger.success(
      `Finish selecting ${winnerIds.size} leader resources, ${loserIds.size} kinds duplicated resources`
    );

    if (winnerIds.size > 0) {
      await retryDatabaseFn(
        () =>
          this.database
            .update(resourceSchema)
            .set({ duplicatedId: null })
            .where(inArray(resourceSchema.id, [...winnerIds])),
        { count: 5 }
      );
    }

    for (const [duplicatedId, ids] of loserIds) {
      await retryDatabaseFn(
        () =>
          this.database
            .update(resourceSchema)
            .set({ duplicatedId })
            .where(inArray(resourceSchema.id, [...ids])),
        { count: 5 }
      );
    }

    this.logger.success(
      `Finish marking ${winnerIds.size} leader resources, ${loserIds.size} kinds duplicated resources`
    );

    return {
      attached: [...attach],
      detached: [...detach]
    };
  }

  private async ensureParties(resources: NewResource[]) {
    const publishers: UserInfo[] = [];
    const fansubs: TeamInfo[] = [];
    for (const resource of resources) {
      if (resource.publisher?.providerId) {
        publishers.push({
          provider: resource.provider,
          providerId: resource.publisher.providerId,
          name: resource.publisher.name,
          avatar: resource.publisher.avatar,
          usedAt: resource.createdAt
        });
      }
      if (resource.fansub?.providerId) {
        fansubs.push({
          provider: resource.provider,
          providerId: resource.fansub.providerId,
          name: resource.fansub.name,
          avatar: resource.fansub.avatar,
          usedAt: resource.createdAt
        });
      }
    }

    await Promise.all([
      this.system.modules.users.insertUsers(publishers),
      this.system.modules.teams.insertTeams(fansubs)
    ]);
  }
}
