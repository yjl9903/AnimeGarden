import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { validator } from 'hono/validator';

import { SupportProviders } from '@animegarden/client';

import type { AppEnv } from '../../utils/hono.ts';
import type { System } from '../../../system/index.ts';

import { patchResource, type ResourcesJobCoordinator } from '../../../resources/jobs.ts';

import { createCronResourceClient, type ResourceAdminOperations } from './cron-client.ts';

/** Mount the authenticated resource routes for forwarding on server and execution on cron. */
export function defineAdminRoutes(sys: System, app: Hono<AppEnv>, jobs?: ResourcesJobCoordinator) {
  const headers = { 'Cache-Control': 'no-store' };
  const operations: ResourceAdminOperations = jobs
    ? {
        fetch: (provider) => Response.json(jobs.queueFetch(provider), { status: 202 }),

        sync: (provider, range) => Response.json(jobs.queueSync(provider, range), { status: 202 }),

        get: async (provider, providerId) => {
          const resource = await sys.modules.resources.getAdminResource(provider, providerId);
          return resource
            ? Response.json({ status: 'OK', resource }, { headers })
            : Response.json(
                { status: 'ERROR', code: 'RESOURCE_NOT_FOUND' },
                { status: 404, headers }
              );
        },

        patch: async (request) => {
          const result = await patchResource(sys, request);

          return Response.json(result, { status: result.status === 'ERROR' ? 404 : 200, headers });
        }
      }
    : createCronResourceClient(sys);

  const admin = new Hono<AppEnv>();

  admin.use('*', bearerAuth({ token: sys.secret }));

  admin.post('/providers', async (c) => {
    const resp = await sys.modules.providers.fetchProviders();
    return c.json({
      status: 'OK',
      providers: Object.fromEntries([...resp.values()].map((p) => [p.id, p]))
    } as const);
  });

  const validateProvider = validator('param', (params, c) => {
    const provider = SupportProviders.find((name) => name === params.provider);
    return provider ? { provider } : c.notFound();
  });

  admin.post('/resources/:provider', validateProvider, (c) =>
    operations.fetch(c.req.valid('param').provider, c.get('requestId'))
  );

  admin.post('/resources/:provider/sync', validateProvider, (c) => {
    const start = +(c.req.query('start') ?? '1');
    const end = +(c.req.query('end') ?? '10');
    return operations.sync(c.req.valid('param').provider, { start, end }, c.get('requestId'));
  });

  admin.get('/resources/:provider/:id', validateProvider, (c) =>
    operations.get(c.req.valid('param').provider, c.req.param('id'), c.get('requestId'))
  );

  admin.patch('/resources/:provider/:id', validateProvider, async (c) => {
    const { provider } = c.req.valid('param');
    const body = await c.req.json().catch(() => undefined);
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const keys = Object.keys(payload);
    if (
      !keys.length ||
      keys.some((key) => !['subjectId', 'isDetailHidden', 'force', 'detail'].includes(key)) ||
      ('subjectId' in payload &&
        (typeof payload.subjectId !== 'number' ||
          !Number.isInteger(payload.subjectId) ||
          payload.subjectId <= 0)) ||
      ('isDetailHidden' in payload && typeof payload.isDetailHidden !== 'boolean') ||
      ('force' in payload && payload.force !== true)
    ) {
      return c.json(
        {
          status: 'ERROR',
          message:
            'Expected a positive integer subjectId, a boolean isDetailHidden, or force: true.'
        },
        400
      );
    }
    const providerId = c.req.param('id');
    return operations.patch({ provider, providerId, patch: payload }, c.get('requestId'));
  });

  app.route(jobs ? '/internal/cron' : '/admin', admin);

  return app;
}
