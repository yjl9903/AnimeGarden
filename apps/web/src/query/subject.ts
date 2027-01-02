import { createServerFn } from '@tanstack/react-start';
import { queryOptions, type QueryClient } from '@tanstack/react-query';

import type { Calendar } from 'bgmx/client';

import type { WebBgmSubject } from '../utils/subject';
import { serializeError, type SerializedError } from '../utils/error';

import {
  ResponseCacheControl,
  ResponseStaleTime,
  setCacheControl,
  setErrorResponse
} from '../utils/response';

import {
  getCalendar,
  getCalendars,
  getLatestCalendar,
  getSubjectByIdResult,
  getSubjectPageResult,
  resolveSubjectByName,
  searchSubjects
} from './subject.server';

type SubjectsResponse = {
  ok: boolean;
  subjects: WebBgmSubject[];
};

type SubjectResponse =
  | { ok: true; subject: WebBgmSubject }
  | { ok: false; code: 'NOT_FOUND'; subject: undefined }
  | { ok: false; code: 'SERVER_ERROR'; subject: undefined; error: SerializedError };

type SubjectByNameResponse = {
  ok: boolean;
  subject?: WebBgmSubject;
};

type CalendarResponse = {
  ok: boolean;
  calendar: WebBgmSubject[][];
  season?: string;
};

type CalendarsResponse = {
  ok: boolean;
  calendars: Calendar[];
};

const fetchCalendarsFn = createServerFn({ method: 'GET' }).handler(
  async (): Promise<CalendarsResponse> => {
    try {
      await setCacheControl(ResponseCacheControl.Calendar);
      return {
        ok: true,
        calendars: [...(await getCalendars())].sort((lhs, rhs) =>
          rhs.season.localeCompare(lhs.season)
        )
      };
    } catch (error) {
      console.error('[API]', 'fetchCalendars', error);
      await setErrorResponse();
      return { ok: false, calendars: [] };
    }
  }
);

const fetchCalendarFn = createServerFn({ method: 'GET' })
  .validator((input?: { season?: string }) => ({
    season: input?.season
  }))
  .handler(async ({ data: { season } }): Promise<CalendarResponse> => {
    try {
      if (season && !(await getCalendars()).some((calendar) => calendar.season === season)) {
        await setErrorResponse(404);
        return { ok: false, calendar: [], season };
      }

      const calendar = season
        ? { season, calendar: await getCalendar(season) }
        : await getLatestCalendar();
      await setCacheControl(ResponseCacheControl.Calendar);
      return {
        ok: true,
        calendar: calendar.calendar,
        season: calendar.season
      };
    } catch (error) {
      console.error('[API]', 'fetchCalendar', error);
      await setErrorResponse();
      return { ok: false, calendar: [] };
    }
  });

export function calendarsQueryOptions() {
  return queryOptions({
    queryKey: ['api', 'calendars'] as const,
    queryFn: async ({ signal }) => {
      const resp = await fetchCalendarsFn({ signal });
      if (typeof resp?.ok !== 'boolean' || !Array.isArray(resp.calendars)) {
        return { ok: false, calendars: [] };
      }
      return resp;
    },
    staleTime: ResponseStaleTime.Calendar
  });
}

export function calendarQueryOptions(season?: string) {
  return queryOptions({
    queryKey: ['api', 'calendar', season ?? 'latest'] as const,
    queryFn: async ({ signal, client }) => {
      const resp = await fetchCalendarFn({ data: { season }, signal });
      // A plain JSON proxy response may have no Start result. Never seed a season from it.
      if (typeof resp?.ok !== 'boolean' || !Array.isArray(resp.calendar)) {
        return { ok: false, calendar: [], season };
      }
      if (!season && resp.ok && resp.season) {
        client.setQueryData(['api', 'calendar', resp.season] as const, resp);
      }
      return resp;
    },
    staleTime: ResponseStaleTime.Calendar
  });
}

const fetchSubjectFn = createServerFn({ method: 'GET' })
  .validator((input: number | { subjectId: number; checkVisibility?: boolean }) => ({
    subjectId: typeof input === 'number' ? input : input?.subjectId,
    // Older clients sent only the ID, including when opening a subject page.
    checkVisibility: typeof input === 'number' || input?.checkVisibility === true
  }))
  .handler(async ({ data: { subjectId, checkVisibility } }): Promise<SubjectResponse> => {
    if (!Number.isSafeInteger(subjectId) || subjectId <= 0) {
      await setErrorResponse(404);
      return { ok: false, code: 'NOT_FOUND', subject: undefined };
    }

    try {
      const result = checkVisibility
        ? await getSubjectPageResult(subjectId)
        : await getSubjectByIdResult(subjectId);
      if (result.ok) {
        await setCacheControl(
          checkVisibility ? ResponseCacheControl.List : ResponseCacheControl.Subject
        );
        return result;
      }

      await setErrorResponse(404);
      return result;
    } catch (error) {
      console.error('[API]', 'fetchSubject', subjectId, error);
      await setErrorResponse();
      return {
        ok: false,
        code: 'SERVER_ERROR',
        subject: undefined,
        error: serializeError(error) ?? { name: 'Error', message: 'Failed fetching Subject' }
      } as const;
    }
  });

/** Search and calendar metadata must never seed the visibility-checked page query. */
export function subjectPageQueryOptions(subjectId: number) {
  return queryOptions({
    queryKey: ['api', 'subject-page', subjectId] as const,
    queryFn: async ({ signal }) => {
      const resp = await fetchSubjectFn({ data: { subjectId, checkVisibility: true }, signal });
      // A missing visibility check must not be cached as a 404.
      if (resp?.ok === true && resp.subject) return resp;
      if (resp?.ok === false && (resp.code === 'NOT_FOUND' || resp.error)) return resp;
      throw new Error('Invalid response from fetchSubjectFn');
    },
    staleTime: ResponseStaleTime.List
  });
}

export function subjectQueryOptions(subjectId: number, externalSignal?: AbortSignal) {
  return queryOptions({
    queryKey: ['api', 'subject', subjectId] as const,
    queryFn: async ({ signal }): Promise<SubjectResponse> => {
      const resp = await fetchSubjectFn({
        data: { subjectId },
        signal: externalSignal ? AbortSignal.any([signal, externalSignal]) : signal
      });
      // Metadata is optional on resource lists and in search inputs.
      if (typeof resp?.ok !== 'boolean' || (resp.ok && !resp.subject)) {
        return {
          ok: false,
          code: 'SERVER_ERROR',
          subject: undefined,
          error: { name: 'Error', message: 'Invalid response from fetchSubjectFn' }
        };
      }
      return resp;
    },
    staleTime: ResponseStaleTime.Subject
  });
}

const fetchSubjectByNameFn = createServerFn({ method: 'GET' })
  .validator((name: string) => name.trim())
  .handler(async ({ data: name }): Promise<SubjectByNameResponse> => {
    try {
      await setCacheControl(ResponseCacheControl.Subject);
      return { ok: true, subject: await resolveSubjectByName(name) };
    } catch (error) {
      console.error('[API]', 'fetchSubjectByName', name, error);
      await setErrorResponse();
      return { ok: false };
    }
  });

function subjectByNameQueryOptions(name: string, externalSignal?: AbortSignal) {
  return queryOptions({
    queryKey: ['api', 'subject', 'name', name] as const,
    queryFn: async ({ signal, client }) => {
      const resp = await fetchSubjectByNameFn({
        data: name,
        signal: externalSignal ? AbortSignal.any([signal, externalSignal]) : signal
      });
      if (resp?.ok !== true) return { ok: false, subject: undefined };
      if (resp.subject) seedSubjectQueries(client, [resp.subject]);
      return resp;
    },
    staleTime: ResponseStaleTime.Subject
  });
}

export function subjectsByNameQueryOptions(names: string[], externalSignal?: AbortSignal) {
  return queryOptions({
    queryKey: ['api', 'subjects', 'name', normalizeTexts(names)] as const,
    queryFn: async ({ signal, client }) => {
      // These fan out to single-name queries on purpose: search inputs are tiny, and
      // per-name keys get better reuse across URL resolving and repeated input states.
      const responses = await Promise.all(
        normalizeTexts(names).map((name) =>
          client.query(
            subjectByNameQueryOptions(
              name,
              externalSignal ? AbortSignal.any([signal, externalSignal]) : signal
            )
          )
        )
      );
      return {
        ok: responses.every((resp) => resp.ok),
        subjects: responses.flatMap((resp) => resp.subject ?? [])
      };
    },
    staleTime: ResponseStaleTime.Subject
  });
}

const searchSubjectsFn = createServerFn({ method: 'GET' })
  .validator((input: { keyword: string; limit: number }) => ({
    keyword: input.keyword.trim(),
    limit: input.limit
  }))
  .handler(async ({ data: { keyword, limit } }): Promise<SubjectsResponse> => {
    try {
      await setCacheControl(ResponseCacheControl.Subject);
      return { ok: true, subjects: await searchSubjects(keyword, limit) };
    } catch (error) {
      console.error('[API]', 'searchSubjects', keyword, error);
      await setErrorResponse();
      return { ok: false, subjects: [] };
    }
  });

function subjectSearchKeywordQueryOptions(
  keyword: string,
  limit: number,
  externalSignal?: AbortSignal
) {
  return queryOptions({
    queryKey: ['api', 'subjects', 'search', keyword, limit] as const,
    queryFn: async ({ signal, client }) => {
      const resp = await searchSubjectsFn({
        data: { keyword, limit },
        signal: externalSignal ? AbortSignal.any([signal, externalSignal]) : signal
      });
      if (resp?.ok !== true || !Array.isArray(resp.subjects)) return { ok: false, subjects: [] };
      seedSubjectQueries(client, resp.subjects);
      return resp;
    },
    staleTime: ResponseStaleTime.Subject
  });
}

export function subjectSearchQueryOptions(keywords: string[]) {
  return queryOptions({
    queryKey: ['api', 'subjects', 'search', normalizeTexts(keywords)] as const,
    queryFn: async ({ signal, client }) => {
      // Keep keyword searches individually cached. The N here is bounded by parsed search terms,
      // while single-keyword hits are shared by suggestions across repeated input states.
      const responses = await Promise.all(
        normalizeTexts(keywords).map(
          (keyword) => client.query(subjectSearchKeywordQueryOptions(keyword, 20, signal)) // intention: suggestion-only truncation; move ranking server-side if recall matters.
        )
      );
      return {
        ok: responses.every((resp) => resp.ok),
        subjects: rankSubjectsByKeywordMatches(responses).slice(0, 3)
      };
    },
    staleTime: ResponseStaleTime.Subject
  });
}

function rankSubjectsByKeywordMatches(responses: SubjectsResponse[]) {
  const subjectHits = new Map<number, { subject: WebBgmSubject; count: number }>();

  for (const response of responses) {
    const seen = new Set<number>();
    for (const subject of response.subjects) {
      if (seen.has(subject.id)) continue;
      seen.add(subject.id);

      const hit = subjectHits.get(subject.id);
      if (hit) {
        hit.count++;
      } else {
        subjectHits.set(subject.id, { subject, count: 1 });
      }
    }
  }

  const maxCount = Math.max(0, ...Array.from(subjectHits.values(), ({ count }) => count));

  return Array.from(subjectHits.values())
    .filter(({ count }) => count === maxCount)
    .map(({ subject }) => subject)
    .sort((a, b) => b.id - a.id);
}

function seedSubjectQueries(queryClient: QueryClient, subjects: WebBgmSubject[]) {
  for (const subject of subjects) {
    queryClient.setQueryData(subjectQueryOptions(subject.id).queryKey, { ok: true, subject });
  }
}

function normalizeTexts(texts: string[]) {
  return [...new Set(texts.map((text) => text.trim()).filter(Boolean))];
}
