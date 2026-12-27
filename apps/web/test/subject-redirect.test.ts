import { describe, expect, it } from 'vitest';

import { Route } from '../src/routes/subject/$subject/$page';

function redirectLegacySubject(searchStr: string, subject = '624923') {
  return Route.options.beforeLoad!({
    params: { subject, page: '2' },
    location: { searchStr }
  } as never);
}

describe('legacy Subject pagination links', () => {
  it.each(['', '?page=4&pageSize=10&limit=1&cursor=old', '?subject=123&fansub=&utm_source=test'])(
    'returns to the overview without an effective resource filter (%s)',
    (search) => {
      expect(() => redirectLegacySubject(search)).toThrow(
        expect.objectContaining({
          status: 308,
          options: expect.objectContaining({ href: '/subject/624923', replace: true })
        })
      );
    }
  );

  it.each([
    ['?fansub=ANi', { fansub: 'ANi' }],
    ['?publisher=Team&subject=123&subject=456&page=2&cursor=old&limit=1', { publisher: 'Team' }],
    [
      '?fansub=A%26B&fansub=ANi&keyword=%E7%AE%80%E4%BD%93',
      { fansub: ['A&B', 'ANi'], keyword: '简体' }
    ]
  ] as const)('applies %s to the resource list for the Subject in the path', (search, filter) => {
    expect(() => redirectLegacySubject(search)).toThrow(
      expect.objectContaining({
        status: 308,
        options: expect.objectContaining({
          to: '/resources',
          search: { subject: '624923', ...filter },
          replace: true
        })
      })
    );
  });

  it('keeps invalid IDs on the Subject route for the existing 404 check', () => {
    expect(() => redirectLegacySubject('?fansub=ANi', 'invalid')).toThrow(
      expect.objectContaining({
        options: expect.objectContaining({ href: '/subject/invalid' })
      })
    );
  });
});
