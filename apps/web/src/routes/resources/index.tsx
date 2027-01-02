import { type QueryClient } from '@tanstack/react-query';
import { createFileRoute, useLocation } from '@tanstack/react-router';

import { parseURLSearch, stringifyURLSearch } from '@animegarden/client';

import { APP_HOST } from '~build/env';

import Page from '~/pages/resources.($page)/route';
import { buildResourcesPageHead } from '~/pages/resources.($page)/seo';
import { loadResourceList, useResourceList, subjectQueryOptions } from '~/query';
import { getFeedURL, getTrackingError, serializeError } from '~/utils';
import { toResourcesRouterSearch, type RouterSearch } from '~/utils/routes';
import { ResponseCacheControl, setCacheControl, setErrorResponse } from '~/utils/response';

export const loader = async ({
  context,
  location
}: {
  context: { queryClient: QueryClient };
  location: { href: string };
}) => {
  const url = new URL(location.href, `https://${APP_HOST}`);
  const { filter: requestedFilter } = parseURLSearch(url.searchParams);

  const [infiniteData, subjectResponses] = await Promise.all([
    loadResourceList(context.queryClient, requestedFilter),
    Promise.all(
      (requestedFilter.subjects ?? []).map((id) =>
        context.queryClient.query(subjectQueryOptions(id))
      )
    )
  ]);
  const data = infiniteData.pages[0];

  if (!data) {
    await setErrorResponse(500);
    return {
      hasResults: false,
      requestedFilter,
      filter: requestedFilter,
      subjects: Object.fromEntries(
        subjectResponses.flatMap(({ subject }) => (subject ? [[subject.id, subject]] : []))
      )
    };
  }

  if (data.error) console.error(location.href, data.error);
  if (!data.ok) await setErrorResponse(500);
  else await setCacheControl(ResponseCacheControl.List);

  return {
    hasResults: data.resources.length > 0,
    requestedFilter,
    filter: data.filter ?? requestedFilter,
    subjects: Object.fromEntries(
      subjectResponses.flatMap(({ subject }) => (subject ? [[subject.id, subject]] : []))
    )
  };
};

export const Route = createFileRoute('/resources/')({
  loaderDeps: ({ search }) => toResourcesRouterSearch(search as RouterSearch),
  loader,
  head: ({ loaderData }) =>
    buildResourcesPageHead(loaderData?.filter, loaderData?.subjects, loaderData?.hasResults),
  component: ResourcesRoute
});

function ResourcesRoute() {
  const location = useLocation();
  const loaderData = Route.useLoaderData();
  const query = useResourceList(loaderData.requestedFilter);
  const data = query.data;
  // Keep prior pages visible and let the load-more control offer a retry.
  const error = data.error ?? query.error;
  const search = stringifyURLSearch(data.filter ?? loaderData.filter).toString();

  return (
    <Page
      data={{ ...data, error: serializeError(error) }}
      feedURL={getFeedURL(search ? `?${search}` : undefined)}
      path={`${location.pathname}${location.searchStr}`}
      isLoadingMore={query.isLoadingMore}
      onLoadMore={query.loadMore}
      renderError={getTrackingError(error, 'resources-render-failed')}
    />
  );
}
