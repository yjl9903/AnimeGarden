import { useSuspenseQuery, type QueryClient } from '@tanstack/react-query';
import { createFileRoute, isNotFound, useLocation } from '@tanstack/react-router';

import Page from '~/pages/subject.$subject.($page)/route';
import NotFoundPage, { buildNotFoundPageHeaders, throwNotFoundPage } from '~/pages/not-found/route';
import { buildNotFoundPageHead } from '~/pages/not-found/seo';
import { buildSubjectPageHead } from '~/pages/subject.$subject.($page)/seo';
import { groupResourcesByFansub } from '~/pages/subject.$subject.($page)/utils';

import {
  loadResourcePreview,
  resourcesQueryOptions,
  subjectPageQueryOptions,
  type ResourcePreviewInput
} from '~/query';
import { getTrackingError, serializeError } from '~/utils';
import { ResponseCacheControl, setCacheControl, setErrorResponse } from '~/utils/response';

export const loader = async ({
  context,
  location,
  params
}: {
  context: { queryClient: QueryClient };
  location: { href: string; searchStr: string };
  params: { subject?: string };
}) => {
  const subjectId = +params.subject!;
  if (!Number.isSafeInteger(subjectId) || subjectId <= 0) {
    throwNotFoundPage('subject');
  }

  // Keep the resource list out of the dehydrated state of a hidden page.
  const subjectResp = await context.queryClient.query(subjectPageQueryOptions(subjectId));
  if (!subjectResp.ok) {
    if (subjectResp.code !== 'NOT_FOUND') {
      throw new Error(subjectResp.error.message);
    }
    throwNotFoundPage('subject');
  }
  const subject = subjectResp.subject;

  const requestedFilter = {
    subject: subjectId,
    limit: 1000,
    types: ['动画', '合集']
  } satisfies ResourcePreviewInput;

  const resourcesResp = await loadResourcePreview(context.queryClient, requestedFilter);
  const { ok, error } = resourcesResp;

  if (error) {
    console.error(location.href, error);
  }

  if (!ok) {
    await setErrorResponse(500);
  } else {
    await setCacheControl(ResponseCacheControl.List);
  }

  return {
    ok,
    requestedFilter,
    filter: resourcesResp.filter ?? requestedFilter,
    subjectId,
    subject
  };
};

export const Route = createFileRoute('/subject/$subject')({
  loader,
  head: ({ loaderData, params, match }) =>
    isNotFound(match.error)
      ? buildNotFoundPageHead()
      : loaderData?.subject
        ? buildSubjectPageHead(loaderData.subject, loaderData.filter, params.subject!)
        : {},
  headers: ({ match }) => buildNotFoundPageHeaders(match.error),
  notFoundComponent: NotFoundPage,
  component: SubjectRoute
});

function SubjectRoute() {
  const location = useLocation();
  const loaderData = Route.useLoaderData();
  const resourcesQuery = useSuspenseQuery(resourcesQueryOptions(loaderData.requestedFilter));
  const resourcesData = resourcesQuery.data;
  // Keep the previous overview visible if its single-batch refresh fails.
  const error = resourcesData.error ?? resourcesQuery.error ?? undefined;
  const data = {
    ...loaderData,
    ...resourcesData,
    subjectId: loaderData.subjectId,
    subject: loaderData.subject,
    resources: groupResourcesByFansub(resourcesData.resources),
    error: serializeError(error)
  };

  return (
    <Page
      data={data}
      path={`${location.pathname}${location.searchStr}`}
      renderError={getTrackingError(error, 'subject-render-failed')}
    />
  );
}
