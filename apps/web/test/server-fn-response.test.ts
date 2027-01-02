import { MutationObserver, QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Simulate a server function resolving without a result, after the transport has decoded JSON.
const callServerFn = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-start', async (original) => ({
  ...(await original<typeof import('@tanstack/react-start')>()),
  createServerFn: () => ({
    validator() {
      return this;
    },
    handler: () => callServerFn
  })
}));

import {
  calendarQueryOptions,
  calendarsQueryOptions,
  collectionQueryOptions,
  generateCollectionMutationOptions,
  resourceDetailQueryOptions,
  subjectPageQueryOptions,
  subjectQueryOptions,
  subjectSearchQueryOptions,
  subjectsByNameQueryOptions
} from '../src/query';

let client: QueryClient;
beforeEach(() => {
  callServerFn.mockReset();
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});
afterEach(() => client.clear());

it('uses empty calendars and never seeds a season from an invalid response', async () => {
  await expect(client.query(calendarsQueryOptions())).resolves.toEqual({
    ok: false,
    calendars: []
  });
  callServerFn.mockResolvedValueOnce({ ok: true, season: '2026-10' });
  await expect(client.query(calendarQueryOptions())).resolves.toMatchObject({
    ok: false,
    calendar: []
  });
  expect(client.getQueryData(calendarQueryOptions('2026-10').queryKey)).toBeUndefined();
});

it('keeps optional subject metadata failures separate from page visibility', async () => {
  await expect(client.query(subjectQueryOptions(42))).resolves.toMatchObject({
    ok: false,
    code: 'SERVER_ERROR',
    subject: undefined
  });
  await expect(client.query(subjectPageQueryOptions(42))).rejects.toThrow('fetchSubjectFn');
  callServerFn.mockResolvedValueOnce({ ok: false, code: 'NOT_FOUND', subject: undefined });
  await expect(client.query(subjectPageQueryOptions(42))).resolves.toMatchObject({
    code: 'NOT_FOUND'
  });
});

it('keeps valid matches when a name or keyword has no server result', async () => {
  const subject = { id: 42, title: 'match' };
  const terms = ['missing', 'match'];
  callServerFn.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ ok: true, subject });
  await expect(client.query(subjectsByNameQueryOptions(terms))).resolves.toEqual({
    ok: false,
    subjects: [subject]
  });
  callServerFn
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ok: true, subjects: [subject] });
  await expect(client.query(subjectSearchQueryOptions(terms))).resolves.toEqual({
    ok: false,
    subjects: [subject]
  });
  expect(client.getQueryData(subjectQueryOptions(42).queryKey)).toEqual({ ok: true, subject });
});

it('does not cache missing detail or collection responses as successful queries', async () => {
  const detail = resourceDetailQueryOptions('dmhy', '123');
  const collection = collectionQueryOptions('hash');
  await expect(client.query(detail)).rejects.toThrow('fetchResourceDetailFn');
  await expect(client.query(collection)).rejects.toThrow('fetchCollectionFn');
  expect(client.getQueryData(detail.queryKey)).toBeUndefined();
  expect(client.getQueryData(collection.queryKey)).toBeUndefined();

  const missing = { ok: false, code: 'NOT_FOUND' };
  callServerFn.mockResolvedValue(missing);
  await expect(client.query(detail)).resolves.toEqual(missing);
  await expect(client.query(collection)).resolves.toEqual(missing);
});

it('treats a missing collection result or hash as a failed creation', async () => {
  const mutation = new MutationObserver(client, generateCollectionMutationOptions());
  const input = { name: 'test', authorization: '', filters: [] };
  for (const response of [undefined, { ok: true }, { ok: true, hash: ' ' }]) {
    callServerFn.mockResolvedValueOnce(response);
    await expect(mutation.mutate(input)).resolves.toMatchObject({
      ok: false,
      code: 'INVALID_RESPONSE'
    });
  }
  callServerFn.mockResolvedValueOnce({ ok: true, hash: 'valid' });
  await expect(mutation.mutate(input)).resolves.toEqual({ ok: true, hash: 'valid' });
});
