import { createFileRoute, isNotFound, redirect } from '@tanstack/react-router';

import NotFoundPage, { buildNotFoundPageHeaders, throwNotFoundPage } from '~/pages/not-found/route';
import { buildNotFoundPageHead } from '~/pages/not-found/seo';
import { getResourcesRouteLink, isLegacyResourcePage } from '~/utils/routes';

/** Keep old bookmarks useful without redirecting malformed paths to indexable pages. */
export const loader = ({
  location,
  params
}: {
  location: { searchStr: string };
  params: { page: string };
}) => {
  if (!isLegacyResourcePage(params.page)) throwNotFoundPage('page');
  throw redirect({
    ...getResourcesRouteLink(location.searchStr),
    statusCode: 308,
    replace: true
  });
};

export const Route = createFileRoute('/resources/$page')({
  loader,
  head: ({ match }) => (isNotFound(match.error) ? buildNotFoundPageHead() : {}),
  headers: ({ match }) => buildNotFoundPageHeaders(match.error),
  notFoundComponent: NotFoundPage
});
