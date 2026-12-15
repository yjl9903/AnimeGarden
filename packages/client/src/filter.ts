import type { ResolvedFilterOptions, Resource } from './types';

import {
  BANGUMI_BANNED_FANSUBS,
  BANGUMI_BANNED_PUBLISHERS,
  makeTitleFilter,
  normalizeTitleFilter
} from '@animegarden/shared';

/** Filter API results locally. Full-text search requires the server's tokenized index. */
export function makeResourcesFilter(filter: Omit<ResolvedFilterOptions, 'duplicate'>) {
  const conds: Array<(res: Resource) => boolean> = [];

  const {
    provider,
    preset,
    subjects,
    publishers,
    fansubs,
    types,
    before,
    after
  } = filter;

  if (provider) {
    conds.push((r) => r.provider === provider);
  }

  const titleFilter = makeTitleFilter(normalizeTitleFilter(filter));
  if (titleFilter) conds.push(titleFilter);

  if (subjects && subjects.length > 0) {
    conds.push((r) => subjects.some((s) => r.subjectId === s));
  }
  if (preset === 'bangumi') {
    conds.push(
      (r) =>
        !BANGUMI_BANNED_PUBLISHERS.includes(r.publisher.name) &&
        (!r.fansub || !BANGUMI_BANNED_FANSUBS.includes(r.fansub.name))
    );
  }

  if ((publishers && publishers.length > 0) || (fansubs && fansubs.length > 0)) {
    conds.push(
      (r) =>
        (publishers?.some((p) => r.publisher.name === p) ?? false) ||
        (fansubs?.some((p) => r.fansub?.name === p) ?? false)
    );
  }

  if (types && types.length > 0) {
    conds.push((r) => types.some((t) => r.type === t));
  }
  if (before) {
    const t = before.getTime();
    conds.push((r) => r.createdAt.getTime() <= t);
  }
  if (after) {
    const t = after.getTime();
    conds.push((r) => r.createdAt.getTime() >= t);
  }

  return (res: Resource) => {
    return conds.every((c) => c(res));
  };
}
