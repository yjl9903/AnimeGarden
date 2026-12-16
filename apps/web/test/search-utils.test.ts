import { describe, expect, it, beforeAll, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';

import {
  parseSearchInput,
  resolveSearchURL,
  stringifySearchTextAsync
} from '../src/layouts/Search/utils';
import { subjectQueryOptions, subjectSearchQueryOptions } from '../src/query/subject';

const queryClient = {
  query: async () => ({
    subject: { id: 330279, title: '葬送的芙莉莲' },
    subjects: [{ id: 330279 }]
  })
} as any;

describe('search utils', () => {
  beforeAll(() => {
    Object.defineProperty(globalThis, 'location', {
      value: {
        origin: 'https://animes.garden',
        host: 'animes.garden'
      },
      configurable: true
    });
  });

  it('parses subject names without resolving bgmd on the client', () => {
    const filter = parseSearchInput('动画:葬送的芙莉莲');

    expect(filter.subjects).toEqual(['葬送的芙莉莲']);
  });

  it('keeps regular and advanced search fields', () => {
    const filter = parseSearchInput('葬送 简体 包含:1080p 排除:繁体 类型:动画');

    expect(filter).toMatchObject({
      search: ['葬送', '简体'],
      include: [],
      keywords: ['1080p'],
      exclude: ['繁体'],
      types: ['动画'],
      subjects: []
    });
  });

  it('keeps full-text search and both keyword groups on preview and resubmission', async () => {
    const params = new URLSearchParams({
      exclude: '合集',
      fansub: 'Some Group',
      keyword: '1080p',
      search: 'Work Title'
    });
    const input = await stringifySearchTextAsync(queryClient, params);

    expect(input).toBe('"Work Title" 包含:1080p 排除:合集 字幕组:"Some Group"');
    expect(parseSearchInput(input)).toMatchObject({
      search: ['Work Title'],
      include: [],
      keywords: ['1080p'],
      exclude: ['合集']
    });
    const submitted = await resolveSearchURL(queryClient, input);
    expect(submitted).toBe('/resources?' + params.toString());
  });

  it.each([
    ['A B', 'search=A&search=B'],
    ['A B +1080p', 'keyword=1080p&search=A&search=B'],
    ['A C 包含:1080p', 'keyword=1080p&search=A&search=C'],
    ['A B -PV', 'exclude=PV&search=A&search=B'],
    ['+1080p -PV', 'exclude=PV&keyword=1080p'],
    ['标题:A 标题:B', 'include=A&include=B'],
    ['标题:A B +1080p', 'include=A&include=B&keyword=1080p'],
    ['A 匹配：B -PV', 'exclude=PV&include=A&include=B'],
    ['title:A B', 'include=A&include=B']
  ])('uses title matching only for explicit title operators in %s', async (input, query) => {
    expect(await resolveSearchURL(queryClient, input)).toBe('/resources?' + query);
  });

  it('round-trips literal quotes and backslashes in title filters', async () => {
    const params = new URLSearchParams({
      exclude: 'A "quoted" word',
      include: 'Work Title',
      keyword: String.raw`A\B`
    });
    const input = await stringifySearchTextAsync(queryClient, params);
    expect(await resolveSearchURL(queryClient, input)).toBe('/resources?' + params.toString());
  });

  it('builds subject URLs after subject names are resolved', async () => {
    await expect(resolveSearchURL(queryClient, '动画:葬送的芙莉莲')).resolves.toBe(
      '/subject/330279'
    );
  });

  it('builds resource URLs when subject search has extra filters', async () => {
    await expect(resolveSearchURL(queryClient, '动画:葬送的芙莉莲 包含:1080p')).resolves.toBe(
      '/resources?keyword=1080p&subject=330279'
    );
  });

  it('stringifies subject ids with async subject titles', async () => {
    await expect(
      stringifySearchTextAsync(queryClient, new URLSearchParams('subject=330279'))
    ).resolves.toBe('动画:葬送的芙莉莲');
  });

  it('reuses fresh cached subjects without fetching during search text formatting', async () => {
    const cache = new QueryClient();
    const options = subjectQueryOptions(330279);
    cache.setQueryData(
      options.queryKey,
      {
        ok: true,
        subject: {
          id: 330279,
          title: '葬送的芙莉莲',
          search: { include: [] },
          platform: 'TV',
          poster: '',
          summary: '',
          alias: {},
          tags: []
        }
      },
      { updatedAt: Date.now() }
    );
    const fetch = vi
      .spyOn(cache.getQueryCache().find({ queryKey: options.queryKey })!, 'fetch')
      .mockRejectedValue(new Error('Unexpected refetch'));
    try {
      await expect(
        stringifySearchTextAsync(cache, new URLSearchParams('subject=330279'))
      ).resolves.toBe('动画:葬送的芙莉莲');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
      cache.clear();
    }
  });

  it('ranks subject suggestions by matched keyword count then id descending', async () => {
    const subject = (id: number) => ({ id, title: `subject-${id}`, search: { include: [] } });
    const subjectsByKeyword: Record<string, ReturnType<typeof subject>[]> = {
      foo: [subject(1), subject(2), subject(4), subject(5), subject(3)],
      bar: [subject(5), subject(3), subject(4)]
    };
    const query = subjectSearchQueryOptions(['foo', 'bar']);
    const result = await query.queryFn!({
      signal: new AbortController().signal,
      client: {
        query: async (options: { queryKey: readonly unknown[] }) => {
          const limit = options.queryKey[4] as number;
          return {
            ok: true,
            subjects: subjectsByKeyword[options.queryKey[3] as string].slice(0, limit)
          };
        }
      }
    } as any);

    expect(result.subjects.map((item) => item.id)).toEqual([5, 4, 3]);
  });
});
