import {
  BANGUMI_BANNED_FANSUBS,
  BANGUMI_BANNED_PUBLISHERS,
  makeTitleFilter
} from '@animegarden/shared';

import type { System } from '../system/index.ts';

import type { DatabaseFilterOptions, DatabaseResource } from './types.ts';

/** Apply the normalized database filters to cached resources. */
export function buildFilterConds(system: System, filter: DatabaseFilterOptions) {
  const conds: Array<(r: DatabaseResource) => boolean> = [];
  const {
    preset,
    provider,
    duplicate,
    publishers,
    fansubs,
    types,
    subjects,
    before,
    after
  } = filter;

  if (provider) {
    conds.push((r) => r.provider === provider);
  }
  if (!duplicate) {
    conds.push((r) => r.duplicatedId === null || r.duplicatedId === undefined);
  }

  const titleFilter = makeTitleFilter(filter);
  if (titleFilter) conds.push(titleFilter);

  if (subjects && subjects.length > 0) {
    conds.push((r) => subjects.some((s) => r.subjectId === s));
  }
  if ((publishers && publishers.length > 0) || (fansubs && fansubs.length > 0)) {
    conds.push(
      (r) =>
        (publishers?.some((p) => r.publisherId === p) ?? false) ||
        (fansubs?.some((p) => r.fansubId === p) ?? false)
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

  switch (preset) {
    case 'bangumi': {
      const bannedPublishers = BANGUMI_BANNED_PUBLISHERS.map(
        (name) => system.modules.users.getByName(name)?.id
      ).filter((id) => id !== undefined);
      if (bannedPublishers.length > 0) {
        conds.push((r) => !r.publisherId || !bannedPublishers.includes(r.publisherId));
      }

      const bannedFansubs = BANGUMI_BANNED_FANSUBS.map(
        (name) => system.modules.teams.getByName(name)?.id
      ).filter((id) => id !== undefined);
      if (bannedFansubs.length > 0) {
        conds.push((r) => !r.fansubId || !bannedFansubs.includes(r.fansubId));
      }
    }
  }

  return conds;
}
