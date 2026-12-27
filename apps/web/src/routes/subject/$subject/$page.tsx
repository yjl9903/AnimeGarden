import { createFileRoute, redirect } from '@tanstack/react-router';

import { getResourcesRouteLink } from '~/utils/routes';

export const Route = createFileRoute('/subject/$subject/$page')({
  // Redirect before the parent loader fetches the unfiltered Subject overview.
  beforeLoad: ({ location, params }) => {
    const subjectId = Number(params.subject);
    if (Number.isSafeInteger(subjectId) && subjectId > 0) {
      // The path owns the Subject ID. Only the resource list applies additional filters.
      const search = new URLSearchParams({ subject: String(subjectId) });
      for (const [key, value] of new URLSearchParams(location.searchStr)) {
        if (key !== 'subject' && value.trim()) search.append(key, value);
      }
      const link = getResourcesRouteLink(search);
      if (Object.keys(link.search).some((key) => key !== 'subject')) {
        throw redirect({ ...link, statusCode: 308, replace: true });
      }
    }

    throw redirect({
      href: `/subject/${encodeURIComponent(params.subject!)}`,
      statusCode: 308,
      replace: true
    });
  }
});
