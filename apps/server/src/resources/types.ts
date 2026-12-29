import type { ParseResult } from 'anipar';
import type { ResourceCursor } from '@animegarden/shared';
import type { ResolvedFilterOptions } from '@animegarden/client';

import type { NotifiedResource } from '../system/types.ts';

/** Query-layer pagination: the input boundary has normalized limit and decoded/validated cursor. */
export interface ResolvedPaginationOptions {
  limit: number;

  cursor?: ResourceCursor;
}

export interface NewParty {
  providerId?: string;

  name: string;

  avatar?: string;
}

export interface NewResource {
  provider: string;

  providerId: string;

  title: string;

  href: string;

  type: string;

  magnet: string;

  tracker: string;

  // x KB, y MB, ...
  size: string | number;

  createdAt: Date;

  fetchedAt?: Date;

  publisher?: NewParty;

  fansub?: NewParty;

  isDeleted?: boolean | null | undefined;
}

export interface DatabaseResource {
  id: number;

  provider: string;

  providerId: string;

  title: string;

  href: string;

  type: string;

  magnet: string;

  tracker: string;

  /** Resource size stored internally in KiB. */
  size: number;

  createdAt: Date;

  fetchedAt: Date;

  indexedAt: Date;

  publisherId: number;

  fansubId: number | null;

  subjectId: number | null;

  /** Older Redis list entries can predate the publication setting. */
  isDetailHidden?: boolean;

  isDeleted: boolean | null;

  duplicatedId: number | null;

  metadata: { anipar?: ParseResult } | null;
}

export type RedisQueryResource = Omit<DatabaseResource, 'createdAt' | 'fetchedAt' | 'indexedAt'> & {
  createdAt: string;
  fetchedAt: string;
  indexedAt: string;
};

export interface UpsertResourcesOptions {
  /**
   * Whether match resources' title with active subjects
   *
   * @default true
   */
  indexSubject?: boolean;

  /**
   * Whether a failed subject match may overwrite an existing subject id with null.
   *
   * @default false
   */
  resetSubjectId?: boolean;
}

export type InsertResourcesOptions = UpsertResourcesOptions;

export interface UpsertResourcesResult {
  inserted: NotifiedResource[];

  updated: NotifiedResource[];

  changed: number[];

  errors: NewResource[];
}

export interface DuplicateMaintenanceResult {
  attached: number[];

  detached: number[];
}

export interface SyncDeletedResourcesResult {
  deleted: NotifiedResource[];
}

export type DatabaseFilterOptions = Omit<
  Partial<ResolvedFilterOptions>,
  'publishers' | 'fansubs'
> & {
  publishers?: number[];
  fansubs?: number[];
};
