import { execFile } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeExecutor, makeServer } from '../src/server';
import { forwardToCron } from '../src/server/routes/admin/cron-client';
import type { AppEnv } from '../src/server/utils/hono';
import type { System } from '../src/system';

const secret = 'test-secret';
const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
const queueFetch = vi.fn();
const queueSync = vi.fn();
const getAdminResource = vi.fn();
const patchResource = vi.fn();
const getSubject = vi.fn();
const getAdminSubject = vi.fn();
const setSubjectHidden = vi.fn();
const forceRefreshByProviderId = vi.fn();
let cron: Hono<AppEnv>;
let server: Hono<AppEnv>;
let serverSystem: System;
const options = { cronUrl: '' };
const logger = { info: vi.fn(), error: vi.fn() };
let listener: ReturnType<typeof serve>;

/** Exercise both sets of routes over loopback without Redis or a backing database. */
beforeAll(async () => {
  const sys = {
    secret,
    initialize: vi.fn(),
    logger,
    options: {},
    modules: {
      providers: { fetchProviders: vi.fn().mockResolvedValue(new Map()) },
      subjects: { getSubject, getAdminSubject, setSubjectHidden },
      resources: {
        getAdminResource,
        patchResource,
        details: { deleteRedisCache: vi.fn(), forceRefreshByProviderId }
      }
    },
    notifyRefreshedResources: vi.fn()
  } as unknown as System;
  const executor = await makeExecutor(sys, {});
  vi.spyOn(executor.jobs, 'queueFetch').mockImplementation(queueFetch);
  vi.spyOn(executor.jobs, 'queueSync').mockImplementation(queueSync);
  cron = executor.hono;
  cron.post('/echo', async (c) => c.text(await c.req.text(), 201));
  listener = serve({ hostname: '127.0.0.1', port: 0, fetch: cron.fetch });
  await once(listener, 'listening');
  options.cronUrl = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  serverSystem = { ...sys, options } as System;
  server = (await makeServer(serverSystem, {})).hono;
});

beforeEach(() => {
  vi.clearAllMocks();
  getSubject.mockReturnValue({ id: 200 });
  forceRefreshByProviderId.mockResolvedValue(true);
  patchResource.mockResolvedValue({
    changed: true,
    previous: { subjectId: 100 },
    resource: { id: 1, provider: 'dmhy', providerId: '723509', title: 'resource', subjectId: 200 }
  });
});

afterAll(async () => {
  if (listener) await new Promise<void>((resolve) => listener.close(() => resolve()));
});

function patch(body: unknown, requestHeaders: HeadersInit = headers) {
  return server.request('/admin/resource/dmhy/723509', {
    method: 'PATCH',
    headers: requestHeaders,
    body: JSON.stringify(body)
  });
}

it('removes the former management paths on both services', async () => {
  for (const [app, prefix] of [
    [server, '/admin'],
    [cron, '/internal/cron']
  ] as const) {
    for (const [method, suffix] of [
      ['POST', 'providers'],
      ['POST', 'resources/dmhy'],
      ['POST', 'resources/dmhy/sync'],
      ['GET', 'resources/dmhy/123'],
      ['PATCH', 'resources/dmhy/123'],
      ['GET', 'subjects/200'],
      ['PATCH', 'subjects/200']
    ]) {
      const response = await app.request(`${prefix}/${suffix}`, { method, headers });
      expect(response.status).toBe(404);
    }
  }
  expect(queueFetch).not.toHaveBeenCalled();
  expect(queueSync).not.toHaveBeenCalled();
});

describe('admin subject requests over cron HTTP', () => {
  const path = '/admin/subject/200';
  const patchPage = (body: unknown) =>
    server.request(path, { method: 'PATCH', headers, body: JSON.stringify(body) });

  it('manages subject visibility through the admin skill script', async ({ onTestFinished }) => {
    // Run the actual CLI against both local HTTP hops with a simulated database row.
    const api = serve({ hostname: '127.0.0.1', port: 0, fetch: server.fetch });
    onTestFinished(() => new Promise<void>((done) => api.close(() => done())));
    await once(api, 'listening');
    const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const script = resolve(
      import.meta.dirname,
      '../../../.agents/skills/animegarden-admin/scripts/subject-visibility.mjs'
    );
    const run = async (action: string, id = '200') => {
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [script, action, id, '--url', url],
        {
          env: { ADMIN_SECRET: secret }
        }
      );
      return JSON.parse(stdout);
    };

    const subject = { id: 200, name: '作品', isHidden: false };
    getAdminSubject.mockResolvedValueOnce(subject);
    await expect(run('status')).resolves.toEqual({ status: 'OK', subject });
    expect(setSubjectHidden).not.toHaveBeenCalled();
    for (const [action, isHidden, changed] of [
      ['hide', true, true],
      ['hide', true, false],
      ['restore', false, true]
    ] as const) {
      const next = { ...subject, isHidden };
      setSubjectHidden.mockResolvedValueOnce({ subject: next, changed });
      await expect(run(action)).resolves.toEqual({ status: 'OK', subject: next, changed });
      expect(setSubjectHidden).toHaveBeenLastCalledWith(200, isHidden);
    }
    await expect(run('hide', '1.5')).rejects.toThrow('Bangumi');
    setSubjectHidden.mockResolvedValueOnce({ subject, changed: false });
    await expect(run('hide')).rejects.toThrow('状态不符');
  });

  it('reads, hides and restores the page through authenticated requests', async () => {
    const subject = { id: 200, name: '作品', isHidden: false };
    getAdminSubject.mockResolvedValueOnce(subject);
    const response = await server.request(path, { headers });
    expect(await response.json()).toEqual({ status: 'OK', subject });
    expect(getAdminSubject).toHaveBeenCalledWith(200);
    for (const isHidden of [true, false]) {
      const next = { ...subject, isHidden };
      setSubjectHidden.mockResolvedValueOnce({ subject: next, changed: true });
      const patched = await patchPage({ isHidden });
      expect(patched.headers.get('Cache-Control')).toBe('no-store');
      expect(await patched.json()).toEqual({ status: 'OK', subject: next, changed: true });
      expect(setSubjectHidden).toHaveBeenLastCalledWith(200, isHidden);
    }
  });

  it('rejects invalid patches before forwarding and reports unknown subjects', async () => {
    expect((await server.request(path)).status).toBe(401);
    for (const id of ['0', '1.5', 'abc', '2147483648']) {
      expect((await server.request(`/admin/subject/${id}`, { headers })).status).toBe(400);
    }
    for (const body of [{}, { isHidden: 'true' }, { isHidden: true, isArchived: true }]) {
      expect((await patchPage(body)).status).toBe(400);
    }
    expect(setSubjectHidden).not.toHaveBeenCalled();
    expect((await patchPage({ isHidden: true })).status).toBe(404);
    expect((await server.request(path, { headers })).status).toBe(404);
  });
});

describe('admin resource requests over cron HTTP', () => {
  it('forwards a POST body and returns the original HTTP response', async () => {
    const response = await forwardToCron(
      serverSystem,
      '/echo',
      {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'plain text'
      },
      'echo-test'
    );

    expect(response?.status).toBe(201);
    expect(response?.headers.get('x-request-id')).toBe('echo-test');
    expect(await response?.text()).toBe('plain text');
  });

  it('returns the cron fetch acknowledgement', async () => {
    const ack = { status: 'OK', job: 'fetch', mode: 'queued', provider: 'dmhy' };
    queueFetch.mockReturnValue(ack);
    const response = await server.request('/admin/provider/dmhy/fetch', {
      method: 'POST',
      headers
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(ack);
    expect(queueFetch).toHaveBeenCalledExactlyOnceWith('dmhy');
  });

  it('passes the page range to cron and preserves already_running', async () => {
    const ack = { status: 'OK', job: 'sync', mode: 'already_running', provider: 'moe' };
    queueSync.mockReturnValue(ack);
    const response = await server.request('/admin/provider/moe/sync?start=3&end=7', {
      method: 'POST',
      headers
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual(ack);
    expect(queueSync).toHaveBeenCalledExactlyOnceWith('moe', { start: 3, end: 7 });
  });

  it('passes subject and force-only patches to the executor', async () => {
    const subject = await patch({ subjectId: 200 });
    expect(subject.status).toBe(200);
    expect(await subject.json()).toMatchObject({
      status: 'OK',
      changed: true,
      previous: { subjectId: 100 }
    });
    expect(patchResource).toHaveBeenCalledExactlyOnceWith('dmhy', '723509', { subjectId: 200 });

    const refresh = await patch({ force: true });
    expect(refresh.status).toBe(200);
    expect(await refresh.json()).toMatchObject({ status: 'OK', detailRefreshed: true });
    expect(forceRefreshByProviderId).toHaveBeenCalledExactlyOnceWith('dmhy', '723509');
  });

  it('hides and restores a resource through the same PATCH endpoint', async () => {
    const resource = {
      id: 1,
      title: 'resource',
      provider: 'dmhy',
      providerId: '723509',
      subjectId: 100,
      isDetailHidden: false
    };
    patchResource.mockImplementation((_provider, _id, { isDetailHidden }) => {
      const previous = { subjectId: resource.subjectId, isDetailHidden: resource.isDetailHidden };
      resource.isDetailHidden = isDetailHidden;
      return { previous, changed: previous.isDetailHidden !== isDetailHidden, resource };
    });
    for (const [isDetailHidden, changed] of [
      [true, true],
      [true, false],
      [false, true]
    ]) {
      const response = await patch({ isDetailHidden });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        status: 'OK',
        changed,
        resource: { isDetailHidden }
      });
    }
    expect(forceRefreshByProviderId).not.toHaveBeenCalled();
  });

  it('ignores detail when sent alone or alongside a subject change', async () => {
    patchResource.mockResolvedValueOnce({
      changed: false,
      previous: { subjectId: 100 },
      resource: { subjectId: 100 }
    });
    const unchanged = await patch({ detail: true });
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ changed: false, resource: { subjectId: 100 } });

    const updated = await patch({ subjectId: 200, detail: true });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ changed: true, resource: { subjectId: 200 } });
    expect(forceRefreshByProviderId).not.toHaveBeenCalled();
  });

  it('uses one resource shape for GET and mixed PATCH requests', async () => {
    const resource = {
      id: 1,
      provider: 'dmhy',
      providerId: '723509',
      title: 'resource',
      subjectId: null,
      isDetailHidden: true
    };
    getAdminResource.mockResolvedValue(resource);
    const path = '/admin/resource/dmhy/723509';
    expect((await server.request(path)).status).toBe(401);
    const read = await server.request(path, { headers });
    expect(await read.json()).toEqual({ status: 'OK', resource });
    const fields = { subjectId: 200, isDetailHidden: false, force: true };
    patchResource.mockResolvedValue({
      previous: { subjectId: null, isDetailHidden: true },
      changed: true,
      resource: { ...resource, subjectId: 200, isDetailHidden: false }
    });
    const written = await patch(fields);
    expect(await written.json()).toMatchObject({
      status: 'OK',
      detailRefreshed: true,
      resource: { subjectId: 200, isDetailHidden: false }
    });
    expect(patchResource).toHaveBeenCalledExactlyOnceWith('dmhy', '723509', fields);
    expect(forceRefreshByProviderId).toHaveBeenCalledOnce();
    getAdminResource.mockResolvedValueOnce(undefined);
    expect((await server.request(path, { headers })).status).toBe(404);
  });

  it('returns domain 404s from cron', async () => {
    getSubject.mockReturnValueOnce(undefined);
    const subject = await patch({ subjectId: 999 });
    expect(subject.status).toBe(404);
    expect(await subject.json()).toMatchObject({ code: 'SUBJECT_NOT_FOUND' });

    patchResource.mockResolvedValueOnce(undefined);
    const resource = await patch({ subjectId: 200 });
    expect(resource.status).toBe(404);
    expect(await resource.json()).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
  });

  it('returns 404 for unsupported providers before processing the request', async () => {
    for (const [method, path] of [
      ['POST', '/admin/provider/unknown/fetch'],
      ['POST', '/admin/provider/unknown/sync'],
      ['GET', '/admin/resource/unknown/123'],
      ['PATCH', '/admin/resource/unknown/123']
    ]) {
      expect((await server.request(path, { method, headers })).status).toBe(404);
    }
    expect(queueFetch).not.toHaveBeenCalled();
    expect(queueSync).not.toHaveBeenCalled();
    expect(getAdminResource).not.toHaveBeenCalled();
    expect(patchResource).not.toHaveBeenCalled();
  });

  it('validates the patch even when cron is unavailable', async () => {
    const saved = options.cronUrl;
    options.cronUrl = '';
    try {
      for (const body of [
        { subjectId: 0 },
        {},
        { force: false },
        { title: 'unsupported' },
        { isDetailHidden: 'false' },
        { isDetailHidden: null },
        []
      ]) {
        expect((await patch(body)).status).toBe(400);
      }
      expect((await patch({ subjectId: 200 })).status).toBe(503);
    } finally {
      options.cronUrl = saved;
    }
    expect(patchResource).not.toHaveBeenCalled();
  });

  it('requires authentication on both hops and exposes only the role-specific prefix', async () => {
    expect((await patch({ subjectId: 200 }, {})).status).toBe(401);
    const path = '/internal/cron/provider/ani/fetch';
    expect((await cron.request(path, { method: 'POST' })).status).toBe(401);
    for (const suffix of ['provider/ani/fetch', 'providers/refresh']) {
      expect(
        (await server.request(`/internal/cron/${suffix}`, { method: 'POST', headers })).status
      ).toBe(404);
      expect((await cron.request(`/admin/${suffix}`, { method: 'POST', headers })).status).toBe(
        404
      );
    }
    expect(queueFetch).not.toHaveBeenCalled();
  });

  it('serves provider metadata under the respective management prefixes', async () => {
    for (const [app, path] of [
      [server, '/admin/providers/refresh'],
      [cron, '/internal/cron/providers/refresh']
    ] as const) {
      expect((await app.request(path, { method: 'POST' })).status).toBe(401);
      const response = await app.request(path, { method: 'POST', headers });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'OK', providers: {} });
    }
  });

  it('preserves a cron application error without a client-side error code mapping', async () => {
    const error = { status: 'ERROR', code: 'JOB_CONFLICT' };
    queueFetch.mockImplementationOnce(() => {
      throw new HTTPException(409, { res: Response.json(error, { status: 409 }) });
    });
    const response = await server.request('/admin/provider/ani/fetch', { method: 'POST', headers });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(error);
  });

  it('forwards the cron response body and headers intact', async () => {
    const body = 'Queue busy.\nTry again later.\n';
    queueFetch.mockImplementationOnce(() => {
      throw new HTTPException(429, {
        res: new Response(body, { status: 429, headers: { 'retry-after': '15' } })
      });
    });
    const response = await server.request('/admin/provider/ani/fetch', { method: 'POST', headers });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('15');
    expect(await response.text()).toBe(body);
  });

  it('maps upstream failures to 503 without retrying writes', async () => {
    queueFetch.mockImplementationOnce(() => {
      throw new Error('job failed');
    });
    const response = await server.request('/admin/provider/ani/fetch', {
      method: 'POST',
      headers
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'ERROR',
      message: 'Cron service unavailable.'
    });
    expect(queueFetch).toHaveBeenCalledTimes(1);
  });
});
