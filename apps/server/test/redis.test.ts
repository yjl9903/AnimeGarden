import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { System } from '../src/system/system.ts';

class UnavailableRedis extends EventEmitter {
  public subscribe = vi.fn((_channel: string, cb: (error?: Error) => void) => {
    cb(new Error('Redis unavailable'));
  });

  public publish = vi.fn(async () => 0);

  public disconnect = vi.fn();
}

describe('System Redis initialization', () => {
  it.each(['cron', 'server', 'cli'] as const)(
    'routes notifications for the %s profile',
    async (profile) => {
      const system = new System({ profile });
      const redis = Object.assign(new EventEmitter(), { subscribe: vi.fn() });
      const publish = vi.fn();
      system.redis = redis as any;
      system.publisherRedis = { publish } as any;
      const refresh = vi.spyOn(system, 'refresh').mockResolvedValue(undefined);
      const notification = {
        resources: { inserted: [], updated: [], deleted: [] },
        duplicated: { attached: [], detached: [] }
      };

      await system.initialize();
      await system.notifyRefreshedResources(notification);
      if (profile === 'cron') {
        expect(publish).toHaveBeenCalledExactlyOnceWith(
          'notify-resources',
          JSON.stringify(notification)
        );
        expect(redis.subscribe).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
      } else {
        expect(redis.subscribe).toHaveBeenCalledWith('notify-resources', expect.any(Function));
        expect(refresh).toHaveBeenCalledExactlyOnceWith(notification);
        expect(publish).not.toHaveBeenCalled();
      }
      await system.close();
    }
  );

  it('does not block system initialization when Redis is unavailable', async () => {
    const system = new System({ profile: 'server' });
    system.redis = new UnavailableRedis() as any;
    system.publisherRedis = new UnavailableRedis() as any;

    await expect(system.initialize()).resolves.toBeUndefined();

    await system.close();
  });
});
