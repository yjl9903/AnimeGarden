import { type Redis as RedisStorage } from 'ioredis';
import { type ConsolaInstance, createConsola } from 'consola';

import type { Database, DatabaseConnection, SystemProfile } from '../connect/database.ts';

import { NOTIFY_CHANNEL } from '../constants.ts';
import { makeChannelMessageBus, subscribeRedisChannelLoose } from '../connect/redis.ts';

import type { Notification } from './types.ts';

import { Module } from './module.ts';
import { getSecret } from './secret.ts';

export type { Database, DatabaseConnection, RedisStorage };

export interface SystemOptions {
  profile: SystemProfile;

  secret?: string;

  postgresUri?: string;

  redisUri?: string;

  /** Private HTTP origin of the cron executor for resource administration. */
  cronUrl?: string;

  site?: string;

  keepshare?: string;

  telegram?: {
    token?: string;

    chatId?: string;
  };
}

export class System<M extends Record<string, Module> = {}> {
  public readonly logger: ConsolaInstance;

  public database!: Database;

  public slowDatabase?: Database;

  public slowQueryConnection?: DatabaseConnection;

  public redis?: RedisStorage;

  public publisherRedis?: RedisStorage;

  public readonly options: SystemOptions;

  public readonly modules: M = {} as M;

  public readonly disposables: Array<() => void | Promise<void>> = [];

  private channelMessageBus: ReturnType<typeof makeChannelMessageBus>;

  private initializing: Promise<void> | undefined = undefined;

  private refreshing: Promise<void> | undefined = undefined;

  public constructor(options: SystemOptions) {
    this.logger = createConsola().withTag(options.profile === 'cron' ? 'worker' : 'system');
    this.options = options;
    this.channelMessageBus = makeChannelMessageBus();
  }

  public async initialize() {
    if (this.initializing) {
      await this.initializing;
      return;
    }

    this.initializing = new Promise(async (res) => {
      try {
        // Init modules
        for (const mod of Object.values(this.modules)) {
          await mod.initialize();
        }
        await this.initializeRedis();

        this.logger.success('Initialized OK');
        res();
      } catch (error) {
        this.logger.error(error);
        process.exit(1);
      }
    });

    await this.initializing;
  }

  /** Read-serving processes refresh their caches when cron publishes a change. */
  private async initializeRedis() {
    const { redis } = this;
    if (this.options.profile === 'cron' || !redis) return;

    this.channelMessageBus.listen(redis);
    this.channelMessageBus.addListener<Notification>(NOTIFY_CHANNEL, (notification) =>
      this.onNotification(notification)
    );
    this.disposables.push(subscribeRedisChannelLoose(redis, NOTIFY_CHANNEL));
  }

  private async onNotification(notification: Notification) {
    const resourceChanges =
      notification.resources.inserted.length +
      notification.resources.updated.length +
      notification.resources.deleted.length;
    const duplicateChanges =
      notification.duplicated.attached.length + notification.duplicated.detached.length;

    this.channelMessageBus.logger.info(
      `Recive update notification message: ${resourceChanges} resource changes, ${duplicateChanges} duplicate changes`
    );

    await this.refresh(notification);
  }

  public async notifyRefreshedResources(notification: Notification) {
    if (this.options.profile === 'cron') {
      if (!this.publisherRedis) return;

      this.channelMessageBus.logger.info(
        `Publish notification to channel ${NOTIFY_CHANNEL}: ${notification.resources.inserted.length} inserted, ${notification.resources.updated.length} updated, ${notification.resources.deleted.length} deleted, ${notification.duplicated.attached.length} attached, ${notification.duplicated.detached.length} detached`
      );

      try {
        await this.publisherRedis.publish(NOTIFY_CHANNEL, JSON.stringify(notification));
      } catch (error) {
        this.channelMessageBus.logger.error(`Publish to ${NOTIFY_CHANNEL} failed`, error);
      }
    } else {
      await this.onNotification(notification);
    }
  }

  public async import() {
    try {
      for (const mod of Object.values(this.modules)) {
        await mod.import();
      }
      this.logger.success('Import OK');
    } catch (error) {
      this.logger.error(error);
      process.exit(1);
    }
  }

  public async refresh(notification: Notification) {
    while (this.refreshing) {
      await this.refreshing;
    }
    const refreshing = new Promise<void>(async (res) => {
      this.logger.info('Start refreshing modules');
      for (const mod of Object.values(this.modules)) {
        try {
          await mod.refresh(notification);
        } catch (error) {
          this.logger.error(error);
        }
      }
      this.logger.success('Refreshed modules OK');
      this.refreshing = undefined;
      res();
    });
    this.refreshing = refreshing;
    await refreshing;
  }

  public get secret() {
    return getSecret();
  }

  public async close() {
    for (const fn of this.disposables) {
      try {
        await fn();
      } catch (error) {
        console.log(error);
      }
    }
  }
}
