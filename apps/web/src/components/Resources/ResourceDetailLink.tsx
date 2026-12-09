import type { ComponentProps } from 'react';

import { Link } from '@tanstack/react-router';

import { isDetailHidden } from '~/query/detail';

type Props = Pick<ComponentProps<'a'>, 'children' | 'onClick' | 'className' | 'aria-label'> & {
  resource: { provider: string; providerId: string; isDetailHidden?: boolean };
  hideWhenUnavailable?: boolean;
};

/** Keep the label when an administrator hides the detail page. */
export function ResourceDetailLink({ resource, hideWhenUnavailable, children, ...props }: Props) {
  if (isDetailHidden(resource)) {
    return hideWhenUnavailable ? null : children;
  }

  return (
    <Link
      to="/detail/$provider/$providerId"
      params={{ provider: resource.provider, providerId: resource.providerId }}
      {...props}
    >
      {children}
    </Link>
  );
}
