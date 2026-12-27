import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';
import { validator } from 'hono/validator';

import { SupportProviders } from '@animegarden/client';

import type { AppEnv } from '../../utils/hono.ts';
import type { System } from '../../../system/index.ts';

import { patchResource, type ResourcesJobCoordinator } from '../../../resources/jobs.ts';

import { createCronAdminClient, type AdminOperations } from './cron-client.ts';

/** Mount the authenticated admin routes for forwarding on server and execution on cron. */
export function defineAdminRoutes(sys: System, app: Hono<AppEnv>, jobs?: ResourcesJobCoordinator) {
  const operations: AdminOperations = jobs
    ? {
        getSubject: async (id) => {
          const subject = await sys.modules.subjects.getAdminSubject(id);
          if (!subject) {
            return Response.json(
              { status: 'ERROR', code: 'SUBJECT_NOT_FOUND' },
              { status: 404, headers: { 'Cache-Control': 'no-store' } }
            );
          }
          return Response.json(
            { status: 'OK', subject },
            { headers: { 'Cache-Control': 'no-store' } }
          );
        },

        patchSubject: async (id, isHidden) => {
          const result = await sys.modules.subjects.setSubjectHidden(id, isHidden);
          if (!result) {
            return Response.json(
              { status: 'ERROR', code: 'SUBJECT_NOT_FOUND' },
              { status: 404, headers: { 'Cache-Control': 'no-store' } }
            );
          }
          return Response.json(
            { status: 'OK', ...result },
            { headers: { 'Cache-Control': 'no-store' } }
          );
        },

        fetch: (provider) => Response.json(jobs.queueFetch(provider), { status: 202 }),

        sync: (provider, range) => Response.json(jobs.queueSync(provider, range), { status: 202 }),

        get: async (provider, providerId) => {
          const resource = await sys.modules.resources.getAdminResource(provider, providerId);
          if (!resource) {
            return Response.json(
              { status: 'ERROR', code: 'RESOURCE_NOT_FOUND' },
              { status: 404, headers: { 'Cache-Control': 'no-store' } }
            );
          }
          return Response.json(
            { status: 'OK', resource },
            { headers: { 'Cache-Control': 'no-store' } }
          );
        },

        patch: async (request) => {
          const result = await patchResource(sys, request);

          return Response.json(result, {
            status: result.status === 'ERROR' ? 404 : 200,
            headers: { 'Cache-Control': 'no-store' }
          });
        }
      }
    : createCronAdminClient(sys);

  const admin = new Hono<AppEnv>();

  admin.use('*', bearerAuth({ token: sys.secret }));

  admin.post('/providers/refresh', async (c) => {
    const resp = await sys.modules.providers.fetchProviders();
    return c.json({
      status: 'OK',
      providers: Object.fromEntries([...resp.values()].map((p) => [p.id, p]))
    } as const);
  });

  const validateSubject = validator('param', (params, c) => {
    const id = Number(params.id);
    // bangumi_id is a positive PostgreSQL integer.
    return /^\d+$/.test(params.id) && id > 0 && id <= 2147483647
      ? { id }
      : c.json({ status: 'ERROR', message: 'Invalid subject id.' }, 400);
  });

  admin.get('/subject/:id', validateSubject, (c) =>
    operations.getSubject(c.req.valid('param').id, c.get('requestId'))
  );

  admin.patch('/subject/:id', validateSubject, async (c) => {
    const body = await c.req.json<{ isHidden?: unknown }>().catch(() => undefined);
    if (typeof body?.isHidden !== 'boolean' || Object.keys(body).length !== 1) {
      return c.json({ status: 'ERROR', message: 'Expected a boolean isHidden.' }, 400);
    }
    return operations.patchSubject(c.req.valid('param').id, body.isHidden, c.get('requestId'));
  });

  const validateProvider = validator('param', (params, c) => {
    const provider = SupportProviders.find((name) => name === params.provider);
    return provider ? { provider } : c.notFound();
  });

  admin.post('/provider/:provider/fetch', validateProvider, (c) =>
    operations.fetch(c.req.valid('param').provider, c.get('requestId'))
  );

  admin.post('/provider/:provider/sync', validateProvider, (c) => {
    const start = +(c.req.query('start') ?? '1');
    const end = +(c.req.query('end') ?? '10');
    return operations.sync(c.req.valid('param').provider, { start, end }, c.get('requestId'));
  });

  admin.get('/resource/:provider/:id', validateProvider, (c) =>
    operations.get(c.req.valid('param').provider, c.req.param('id'), c.get('requestId'))
  );

  admin.patch('/resource/:provider/:id', validateProvider, async (c) => {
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
