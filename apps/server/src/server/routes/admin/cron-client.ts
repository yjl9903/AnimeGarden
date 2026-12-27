import { Agent } from 'undici';

import type { ProviderType } from '@animegarden/client';

import type { System, ResourcePatchRequest, ResourcesSyncRange } from '../../../system/index.ts';

// The CLI sets an HTTP proxy for scrapers. Connect directly to the private cron host.
const cronDispatcher = new Agent();

/** HTTP responses for the local executor and the forwarding server share the same contract. */
export interface AdminOperations {
  fetch(provider: ProviderType, requestId: string): Response | Promise<Response>;

  sync(
    provider: ProviderType,
    range: ResourcesSyncRange,
    requestId: string
  ): Response | Promise<Response>;

  get(provider: ProviderType, providerId: string, requestId: string): Promise<Response>;

  patch(request: ResourcePatchRequest, requestId: string): Promise<Response>;

  getSubject(id: number, requestId: string): Promise<Response>;

  patchSubject(id: number, isHidden: boolean, requestId: string): Promise<Response>;
}

/** Forward an HTTP request to cron. The caller encodes the body and interprets the response. */
export async function forwardToCron(
  sys: System,
  path: string,
  init: RequestInit,
  requestId: string
) {
  if (!sys.options.cronUrl) return undefined;

  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${sys.secret}`);
  headers.set('x-request-id', requestId);

  const options: RequestInit & { dispatcher: Agent } = {
    ...init,
    headers,
    dispatcher: cronDispatcher,
    redirect: 'error'
  };

  return fetch(new URL(path, sys.options.cronUrl), options);
}

/** Send validated admin operations to the cron executor over authenticated HTTP. */
export function createCronAdminClient(sys: System): AdminOperations {
  async function requestCron(
    path: string,
    init: RequestInit,
    requestId: string
  ): Promise<Response> {
    try {
      const response = await forwardToCron(sys, path, init, requestId);
      if (response) {
        const { status } = response;
        // Authentication on this hop uses the server's own credential.
        if (status < 500 && status !== 401 && status !== 403) {
          return response;
        }

        await response.body?.cancel();
        sys.logger.error(`Cron returned HTTP ${status}`);
      }
    } catch (error) {
      sys.logger.error('Cron request failed', error);
    }

    return Response.json(
      { status: 'ERROR', message: 'Cron service unavailable.' },
      { status: 503 }
    );
  }

  return {
    getSubject: (id, requestId) =>
      requestCron(`/internal/cron/subject/${id}`, { method: 'GET' }, requestId),

    patchSubject: (id, isHidden, requestId) =>
      requestCron(
        `/internal/cron/subject/${id}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ isHidden })
        },
        requestId
      ),

    fetch: (provider, requestId) =>
      requestCron(`/internal/cron/provider/${provider}/fetch`, { method: 'POST' }, requestId),

    sync: (provider, { start, end }, requestId) =>
      requestCron(
        `/internal/cron/provider/${provider}/sync?start=${start}&end=${end}`,
        { method: 'POST' },
        requestId
      ),

    get: (provider, providerId, requestId) =>
      requestCron(
        `/internal/cron/resource/${provider}/${encodeURIComponent(providerId)}`,
        { method: 'GET' },
        requestId
      ),

    patch: ({ provider, providerId, patch }, requestId) =>
      requestCron(
        `/internal/cron/resource/${provider}/${encodeURIComponent(providerId)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch)
        },
        requestId
      )
  };
}
