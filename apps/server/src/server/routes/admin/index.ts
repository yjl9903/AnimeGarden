import { Hono } from 'hono';
import { bearerAuth } from 'hono/bearer-auth';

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

        getResourceDetail: async (provider, providerId) => {
          const detail = await sys.modules.resources.getResourceDetail(provider, providerId);

          return detail
            ? Response.json({ status: 'OK', provider, providerId, detail }, { headers })
            : Response.json(
                { status: 'ERROR', code: 'RESOURCE_NOT_FOUND' },
                { status: 404, headers }
              );
        },

        patchResourceDetail: async (provider, providerId, patch) => {
          const detail = await sys.modules.resources.patchResourceDetail(
            provider,
            providerId,
            patch
          );

          return detail
            ? Response.json({ status: 'OK', provider, providerId, detail }, { headers })
            : Response.json(
                { status: 'ERROR', code: 'RESOURCE_NOT_FOUND' },
                { status: 404, headers }
              );
        },

        patch: async (request) => {
          const result = await patchResource(sys, request);

          return Response.json(result, { status: result.status === 'ERROR' ? 404 : 200 });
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

  for (const provider of SupportProviders) {
    admin
      .post(`/resources/${provider}`, async (c) => {
        return operations.fetch(provider, c.get('requestId'));
      })
      .post(`/resources/${provider}/sync`, async (c) => {
        const start = +(c.req.query('start') ?? '1');
        const end = +(c.req.query('end') ?? '10');
        return operations.sync(provider, { start, end }, c.get('requestId'));
      });

    admin
      .get(`/resources/${provider}/:id/detail`, (c) =>
        operations.getResourceDetail(provider, c.req.param('id'), c.get('requestId'))
      )
      .patch(`/resources/${provider}/:id/detail`, async (c) => {
        const payload = await c.req.json().catch(() => undefined);
        if (typeof payload?.isDetailHidden !== 'boolean' || Object.keys(payload).length !== 1) {
          return c.json({ status: 'ERROR', message: 'Expected a boolean isDetailHidden.' }, 400);
        }

        return operations.patchResourceDetail(
          provider,
          c.req.param('id'),
          { isDetailHidden: payload.isDetailHidden },
          c.get('requestId')
        );
      });

    admin.patch(`/resources/${provider}/:id`, async (c) => {
      const payload = await c.req.json().catch(() => undefined);
      const subjectId = payload?.subjectId;
      const hasSubjectId = subjectId !== undefined;
      const hasDetail = payload?.detail !== undefined;
      const keys =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? Object.keys(payload)
          : [];

      if (
        (!hasSubjectId && payload?.detail !== true) ||
        (hasSubjectId && (!Number.isInteger(subjectId) || subjectId <= 0)) ||
        (hasDetail && payload.detail !== true) ||
        keys.some((key) => key !== 'subjectId' && key !== 'detail')
      ) {
        return c.json(
          {
            status: 'ERROR',
            message: 'Expected a positive integer subjectId or detail: true.'
          } as const,
          400
        );
      }

      const providerId = c.req.param('id');
      const patch = {
        ...(hasSubjectId ? { subjectId } : {}),
        ...(payload.detail === true ? { detail: true as const } : {})
      };
      return operations.patch({ provider, providerId, patch }, c.get('requestId'));
    });
  }

  app.route(jobs ? '/internal/cron' : '/admin', admin);

  return app;
}
