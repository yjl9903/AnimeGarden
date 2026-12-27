import {
  ResourcesDeepPaginationError,
  ResourcesSlowQueryBusyError,
  ResourcesSlowQueryTimeoutError
} from '../../error.ts';

import type { ResolvedPaginationOptions } from '@animegarden/client';

export const MAX_RESOURCES_OFFSET_LIMIT = 1000;

export interface ResourcesQueryErrorResponse {
  status: 400 | 503 | 504;

  message: string;
}

/** Reject resource and feed requests whose last requested row exceeds the shared limit. */
export function assertResourcesPagination(pagination: ResolvedPaginationOptions) {
  if (pagination.page * pagination.pageSize > MAX_RESOURCES_OFFSET_LIMIT) {
    throw new ResourcesDeepPaginationError(MAX_RESOURCES_OFFSET_LIMIT);
  }
}

export function getResourcesQueryErrorResponse(
  error: unknown
): ResourcesQueryErrorResponse | undefined {
  if (error instanceof ResourcesDeepPaginationError) {
    return {
      status: 400,
      message: error.message
    };
  }

  if (error instanceof ResourcesSlowQueryBusyError) {
    return {
      status: 503,
      message: error.message
    };
  }

  if (error instanceof ResourcesSlowQueryTimeoutError) {
    return {
      status: 504,
      message: error.message
    };
  }

  return undefined;
}

export function getResourcesQueryErrorXml(message: string) {
  const escaped = message
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<error>',
    `<message>${escaped}</message>`,
    '</error>'
  ].join('');
}
