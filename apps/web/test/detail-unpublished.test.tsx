import { QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import { ResourceDetailLink } from '../src/components/Resources/ResourceDetailLink';
import { loader } from '../src/routes/detail/$provider/$providerId/route';
import { resourceLink } from '../src/markdown/shared.server';
import { fetchResourceDetailFn } from '../src/query/proxy';

vi.mock('../src/query/proxy', () => ({ fetchResourceDetailFn: vi.fn() }));
vi.mock('../src/utils/response', async (original) => ({
  ...(await original<typeof import('../src/utils/response')>()),
  setCacheControl: vi.fn()
}));
vi.mock('../src/query/subject', () => ({
  calendarQueryOptions: () => ({ queryKey: ['calendar'], queryFn: async () => ({}) })
}));

it('uses the cached detail until it expires, then reads the current visibility', async ({
  onTestFinished
}) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const queryClient = new QueryClient();
  const params = { provider: 'dmhy', providerId: '123' };
  const navigate = () => loader({ context: { queryClient }, params });
  const visible = { ok: true, resource: params };
  vi.mocked(fetchResourceDetailFn)
    .mockResolvedValueOnce(visible as any)
    .mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND' } as any)
    .mockResolvedValueOnce(visible as any);

  await expect(navigate()).resolves.toMatchObject(visible);
  await expect(navigate()).resolves.toMatchObject(visible);
  expect(fetchResourceDetailFn).toHaveBeenCalledOnce();
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  await expect(navigate()).rejects.toMatchObject({
    isNotFound: true,
    headers: { 'Cache-Control': 'no-store' }
  });
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  await expect(navigate()).resolves.toMatchObject(visible);
  expect(fetchResourceDetailFn).toHaveBeenCalledTimes(3);
});

it('keeps hidden titles as text and omits standalone detail actions', () => {
  const resource = { provider: 'dmhy', providerId: '123', isDetailHidden: true };
  expect(
    renderToStaticMarkup(<ResourceDetailLink resource={resource}>标题</ResourceDetailLink>)
  ).toBe('标题');
  expect(
    renderToStaticMarkup(
      <ResourceDetailLink resource={resource} hideWhenUnavailable>
        详情
      </ResourceDetailLink>
    )
  ).toBe('');
  expect(resourceLink('标题', resource)).toBe('标题');
});
