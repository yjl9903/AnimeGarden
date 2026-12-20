import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';

import { defineResourcesRoutes } from '../src/server/routes/resources';
import { defineSitemapsRoutes } from '../src/server/routes/sitemaps';
import type { AppEnv } from '../src/server/utils/hono';
import type { System } from '../src/system';

it('serves hidden detail bodies from cache without a visibility lookup', async () => {
  const resource = { id: 1, provider: 'dmhy', providerId: '123' };
  const detail = { description: 'body' };
  const findFirst = vi.fn().mockResolvedValue({ href: '123_title.html' });
  const result = {
    resource: { ...resource, isDetailHidden: true },
    duplicatedId: 42,
    isDeleted: false,
    detail
  };
  const getByProviderId = vi.fn().mockResolvedValue(result);
  const getByInfoHash = vi.fn().mockResolvedValue(result);
  const app = new Hono<AppEnv>();
  defineResourcesRoutes(
    {
      database: { query: { resources: { findFirst } } },
      modules: { resources: { details: { getByProviderId, getByInfoHash } } }
    } as unknown as System,
    app
  );

  for (const path of [
    '/detail/dmhy/123',
    '/resource/dmhy/123',
    '/detail/dmhy/123_title.html',
    '/detail/infohash/334edb661d53c95231b1385eed8927c9c766b92a'
  ]) {
    const original = await app.request(path);
    expect(original.status).toBe(200);
    expect(await original.json()).toEqual({ status: 'OK', resource, detail, isDeleted: false });

    const internal = await app.request(path + '?internal=true', {
      headers: { 'If-None-Match': original.headers.get('etag')! }
    });
    expect(internal.status).toBe(200);
    expect(internal.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(await internal.json()).toEqual({
      status: 'OK',
      resource: { ...resource, isDetailHidden: true },
      duplicatedId: 42,
      isDeleted: false,
      detail
    });
  }
  // Only the numeric DMHY path needs its existing source URL lookup.
  expect(findFirst).toHaveBeenCalledOnce();
  expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ columns: { href: true } }));
  expect(getByProviderId).toHaveBeenCalledTimes(2);
  expect(getByInfoHash).toHaveBeenCalledTimes(2);
});

it('caches one filtered query per sitemap month', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const january = new Date('2020-01-01T00:00:00+08:00');
  const a = {
    id: 1,
    isDeleted: false,
    duplicatedId: null,
    isDetailHidden: false,
    createdAt: january
  };
  const b = { ...a, id: 2 };
  const rows = [
    a,
    b,
    { ...a, id: 3, isDeleted: true },
    { ...a, id: 4, duplicatedId: 1 },
    { ...a, id: 5, createdAt: new Date('2020-02-01T00:00:00+08:00') }
  ];
  const findMany = vi.fn(({ where }) =>
    rows
      .filter((row) =>
        where(row, {
          and: (...conditions: boolean[]) => conditions.every(Boolean),
          eq: Object.is,
          isNull: (value: unknown) => value === null,
          gte: (left: Date, right: Date) => left >= right,
          lt: (left: Date, right: Date) => left < right
        })
      )
      .map(({ id }) => ({ id }))
  );
  const app = new Hono<AppEnv>();
  defineSitemapsRoutes(
    { database: { query: { resources: { findMany } } } } as unknown as System,
    app
  );
  const month = async () => (await app.request('/sitemaps/2020/1')).json();
  const expireMonth = () => vi.setSystemTime(Date.now() + 60 * 60 * 1000);

  expect(await month()).toMatchObject({ count: 2, resources: [{ id: 1 }, { id: 2 }] });
  a.isDetailHidden = true;
  expect(await month()).toMatchObject({ count: 2 });
  expect(findMany).toHaveBeenCalledOnce();

  expireMonth();
  expect(await month()).toMatchObject({ count: 1, resources: [{ id: 2 }] });
  b.isDetailHidden = true;
  expireMonth();
  expect(await month()).toMatchObject({ status: 'OK', count: 0, resources: [] });
  a.isDetailHidden = false;
  expireMonth();
  expect(await month()).toMatchObject({ count: 1, resources: [{ id: 1 }] });
  expect(findMany).toHaveBeenCalledTimes(4);
});
