import type { ResourcePatch, ResourcePatchRequest } from '../system/types.ts';

import { type ProviderType, SupportProviders, fetchAPI } from '@animegarden/client';

export interface AdminRequestOptions {
  secret?: string;

  url?: string;

  fetch?: typeof globalThis.fetch;
}

/** Sends an authenticated request to an Anime Garden admin endpoint. */
export async function requestAdminAPI<T>(
  path: string,
  init: RequestInit,
  options: AdminRequestOptions
) {
  // Prefer an explicit CLI value, then fall back to secrets loaded from .env.
  const secret =
    options.secret?.trim() || process.env.ADMIN_SECRET?.trim() || process.env.SECRET?.trim();
  if (!secret) {
    throw new Error('Expected --secret, ADMIN_SECRET, or SECRET to contain the admin auth secret');
  }

  return await fetchAPI<T>(path, init, {
    baseURL: options.url,
    fetch: options.fetch,
    headers: {
      authorization: `Bearer ${secret}`,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' })
    }
  });
}

/** Validates and normalizes manager CLI arguments for an admin resource patch. */
export function parseAdminPatchArguments(
  provider: string,
  providerId: string,
  options: { subject?: string | number; force?: boolean; detail?: string }
): ResourcePatchRequest {
  if (!SupportProviders.includes(provider as ProviderType)) {
    throw new Error(`Unsupported resource provider "${provider}"`);
  }

  const normalizedProviderId = providerId.trim();
  if (!normalizedProviderId) {
    throw new Error('Expected <provider-id> to be non-empty');
  }

  const { subject, force, detail } = options;
  const patch: ResourcePatch = {};
  if (subject !== undefined) {
    const subjectId = Number(subject);
    if (!Number.isInteger(subjectId) || subjectId <= 0) {
      throw new Error('Expected --subject to be a positive integer bgm id');
    }
    patch.subjectId = subjectId;
  }

  if (detail !== undefined) {
    if (detail !== 'true' && detail !== 'false') {
      throw new Error('Expected --detail to be true or false');
    }
    patch.isDetailHidden = detail === 'false';
  }

  if (force) patch.force = true;

  if (!Object.keys(patch).length) {
    throw new Error('Expected --subject, --detail or --force');
  }

  return {
    provider: provider as ProviderType,
    providerId: normalizedProviderId,
    patch
  };
}
