import type { ProviderType } from '@animegarden/client';

export interface Notification {
  /** The committed subject snapshot changed; reload from Postgres. */
  subjects?: boolean;

  resources: {
    inserted: NotifiedResource[];

    updated: NotifiedResource[];

    deleted: number[];
  };

  duplicated: {
    attached: number[];

    detached: number[];
  };
}

export interface NotifiedResource {
  id: number;

  provider: ProviderType;

  providerId: string;

  title: string;
}

export interface ResourcesAdminAck {
  status: 'OK';

  mode: 'queued' | 'already_running';

  job: 'fetch' | 'sync';

  provider: ProviderType;
}

/** Page range for a provider sync job. */
export interface ResourcesSyncRange {
  start: number;

  end: number;
}

/** Fields currently supported by the resource patch operation. */
export interface ResourcePatch {
  subjectId?: number;

  isDetailHidden?: boolean;

  /** Force a fresh scrape of the optional detail payload. */
  force?: true;
}

/** Validated resource change submitted to the cron executor. */
export interface ResourcePatchRequest {
  provider: ProviderType;

  providerId: string;

  patch: ResourcePatch;
}

export interface ResourcePatchSuccess {
  status: 'OK';

  changed: boolean;

  previous: {
    subjectId: number | null;
    isDetailHidden: boolean;
  };

  resource: NotifiedResource & {
    subjectId: number | null;
    isDetailHidden: boolean;
  };

  detailRefreshed?: boolean;
}

export interface ResourcePatchError {
  status: 'ERROR';

  code: 'RESOURCE_NOT_FOUND' | 'SUBJECT_NOT_FOUND';

  message: string;
}

export type ResourcePatchAck = ResourcePatchSuccess | ResourcePatchError;
