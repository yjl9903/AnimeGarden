import { useEffect } from 'react';
import type { Resource } from '@animegarden/client';
import type { SerializedError } from '~/utils/error';

import Layout from '~/layouts/Layout';
import Resources from '~/components/Resources';
import type { LoadMoreProps } from '~/components/Resources/load-more';
import { usePreferFansub } from '~/stores/fansubs';
import { getTrackingError, track } from '~/utils';

import { Error } from './Error';
import { FilterCard, type ResourceFilter } from './Filter';

export interface ResourcesIndexProps {
  data: {
    ok: boolean;
    resources: Resource<{ tracker: true }>[];
    pagination?: { complete: boolean };
    filter?: ResourceFilter;
    timestamp?: Date;
    error?: SerializedError;
  };
  feedURL: string;
  path: string;
  isLoadingMore?: boolean;
  onLoadMore?: LoadMoreProps['onLoadMore'];
  renderError: string;
}

export default function ResourcesIndex({
  data,
  feedURL,
  path,
  isLoadingMore,
  onLoadMore,
  renderError
}: ResourcesIndexProps) {
  const { ok, resources, pagination, filter, timestamp, error } = data;

  usePreferFansub(filter?.fansubs ?? undefined);

  useEffect(() => {
    if (!error || !ok) return;

    track('error.fetch-resources', {
      path,
      error: getTrackingError(error, 'resources-fetch-failed')
    });
  }, [error, ok, path]);

  return (
    <Layout feedURL={feedURL} timestamp={timestamp}>
      <div className="w-full pt-13 pb-24">
        {ok ? (
          <>
            <FilterCard
              filter={filter}
              feedURL={feedURL}
              resources={resources}
              complete={pagination?.complete ?? false}
            ></FilterCard>
            <Resources
              resources={resources}
              filter={filter}
              complete={pagination?.complete ?? false}
              isLoadingMore={isLoadingMore}
              hasLoadMoreError={Boolean(error)}
              onLoadMore={onLoadMore}
            ></Resources>
          </>
        ) : (
          <Error
            tracking={{
              error: renderError
            }}
          ></Error>
        )}
      </div>
    </Layout>
  );
}
