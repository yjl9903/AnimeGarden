import { useEffect, useMemo } from 'react';
import { Link } from '@tanstack/react-router';

import { stringifyURLSearch, type ResolvedFilterOptions } from '@animegarden/client';

import Layout from '~/layouts/Layout';
import Resources from '~/components/Resources';
import { ResourcesLoadMoreLink } from '~/components/Resources/load-more';
import { getFeedURL, getTrackingError, track } from '~/utils';
import { getResourcesRouteLink } from '~/utils/routes';
import { getAllSubjectNames } from '~/utils/subject';

import { Error } from '../resources.($page)/Error';

import { SubjectCard } from './subject';
import { groupResourcesByFansub } from './utils';

export function HydrateFallback() {
  return <div></div>;
}

export default function SubjectIndex({
  data,
  path,
  renderError
}: {
  data: {
    ok: boolean;
    subjectId: number;
    subject: any;
    resources: ReturnType<typeof groupResourcesByFansub>;
    /** Completion applies to the full Subject preview, before grouping. */
    pagination?: { complete: boolean };
    filter?: ResolvedFilterOptions;
    timestamp?: Date;
    error: any;
  };
  path: string;
  renderError: string;
}) {
  const { ok, subjectId, subject, resources, filter, timestamp, error } = data;
  const feedURL = getFeedURL(`?${stringifyURLSearch(filter ?? { subject: subjectId })}`);
  const fallbackSearch = useMemo(() => {
    if (!subject) return '';
    return stringifyURLSearch({
      include: getAllSubjectNames(subject!)
    });
  }, [subject]);

  useEffect(() => {
    if (!error || !ok || !subject) return;

    track('error.fetch-resources', {
      path,
      error: getTrackingError(error, 'subject-fetch-failed')
    });
  }, [error, ok, path, subject]);

  return (
    <Layout feedURL={feedURL} timestamp={timestamp} heading={false}>
      <div className="w-full pt-13 pb-24">
        {ok && subject ? (
          <>
            <SubjectCard subject={subject}></SubjectCard>
            <div className="flex flex-col gap-12">
              {resources.map((group) => (
                <div
                  key={
                    group.fansub?.id
                      ? `fansub-${group.fansub.id}`
                      : `publisher-${group.publisher.id}`
                  }
                >
                  <FansubGroupResources
                    subject={subjectId}
                    group={group}
                    filter={filter}
                    hasMore={data.pagination?.complete === false}
                  ></FansubGroupResources>
                </div>
              ))}
            </div>
            {resources.length === 0 && (
              <div className="h-20 text-2xl text-orange-700/80 flex items-center justify-center">
                <span className="mr2 i-carbon-search" />
                <span className="mr2">暂时未索引到相应资源</span>
                <Link
                  {...getResourcesRouteLink(fallbackSearch)}
                  className="text-link"
                  onClick={() => {
                    track('subject.fallback-search', {
                      subject: 'subject:' + subject.id
                    });
                  }}
                >
                  前往搜索
                </Link>
              </div>
            )}
          </>
        ) : (
          <Error
            message={
              !subject ? (
                <span>
                  未找到{' '}
                  <a
                    href={`https://bgm.tv/subject/${subjectId}`}
                    target="_blank"
                    className="text-link"
                  >
                    番剧 {subjectId}
                  </a>
                </span>
              ) : undefined
            }
            tracking={{
              error: !subject ? 'subject-not-found' : renderError
            }}
          ></Error>
        )}
      </div>
    </Layout>
  );
}

function FansubGroupResources({
  subject,
  group,
  filter,
  hasMore
}: {
  subject: number;
  group: ReturnType<typeof groupResourcesByFansub>[number];
  filter?: ResolvedFilterOptions;
  hasMore: boolean;
}) {
  const groupFilter = {
    ...filter,
    subjects: filter?.subjects ?? [subject],
    ...(group.fansub ? { fansubs: [group.fansub.name] } : { publishers: [group.publisher.name] })
  };
  const search = stringifyURLSearch(groupFilter);
  const feedURL = getFeedURL(`?${search}`);

  return (
    <>
      <h2 className="text-2xl font-bold flex items-center gap-2 pr-2">
        <Link {...getResourcesRouteLink(search)} className="text-link-active">
          {group.fansub?.name ?? group.publisher.name}
        </Link>
        <span className="block flex-auto"></span>
        <a
          href={feedURL}
          onClick={() => track('feed.open', { href: feedURL })}
          target="_blank"
          className="flex items-center cursor-pointer text-base font-light text-[#ee802f] border-b-2 border-b-transparent hover:(text-[#ff7800] border-b-[#ff7800])"
        >
          <span className="i-mdi-rss text-sm mr-1 relative top-[1px]"></span>
          <span>RSS</span>
        </a>
      </h2>
      <Resources
        resources={group.resources}
        filter={filter}
        columns={{ fansub: false }}
      ></Resources>
      {hasMore && <ResourcesLoadMoreLink filter={groupFilter} />}
    </>
  );
}
