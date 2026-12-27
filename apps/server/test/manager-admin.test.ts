import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseAdminPatchArguments, requestAdminAPI } from '../src/manager/admin.ts';

describe('manager admin requests', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends authorization and JSON content headers through fetchAPI options', async () => {
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer test-secret');
      expect(headers.get('content-type')).toBe('application/json');
      expect(init?.method).toBe('PATCH');
      expect(init?.body).toBe(JSON.stringify({ subjectId: 200 }));
      return new Response(JSON.stringify({ status: 'OK' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    await expect(
      requestAdminAPI(
        '/admin/resource/dmhy/723509',
        { method: 'PATCH', body: JSON.stringify({ subjectId: 200 }) },
        { secret: 'test-secret', url: 'http://localhost:8080', fetch: fetch as any }
      )
    ).resolves.toMatchObject({ status: 'OK' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('validates and normalizes admin patch arguments', () => {
    expect(parseAdminPatchArguments('dmhy', ' 723509 ', { subject: '200' })).toEqual({
      provider: 'dmhy',
      providerId: '723509',
      patch: { subjectId: 200 }
    });
    expect(parseAdminPatchArguments('dmhy', '723509', { force: true })).toEqual({
      provider: 'dmhy',
      providerId: '723509',
      patch: { force: true }
    });
    expect(parseAdminPatchArguments('dmhy', '723509', { subject: '200', force: true })).toEqual({
      provider: 'dmhy',
      providerId: '723509',
      patch: { subjectId: 200, force: true }
    });

    expect(() => parseAdminPatchArguments('unknown', '1', { subject: '200' })).toThrow(
      'Unsupported resource provider'
    );
    expect(() => parseAdminPatchArguments('dmhy', '', { subject: '200' })).toThrow('<provider-id>');
    expect(() => parseAdminPatchArguments('dmhy', '1', { subject: '0' })).toThrow('--subject');
    expect(() => parseAdminPatchArguments('dmhy', '1', {})).toThrow('--subject');
    expect(parseAdminPatchArguments('dmhy', '1', { detail: 'true' }).patch).toEqual({
      isDetailHidden: false
    });
    expect(
      parseAdminPatchArguments('dmhy', '1', { subject: '200', force: true, detail: 'false' }).patch
    ).toEqual({
      subjectId: 200,
      force: true,
      isDetailHidden: true
    });
    expect(() => parseAdminPatchArguments('dmhy', '1', { detail: 'yes' })).toThrow('--detail');
  });

  it('uses ADMIN_SECRET from the environment when --secret is omitted', async () => {
    vi.stubEnv('ADMIN_SECRET', 'env-admin-secret');
    vi.stubEnv('SECRET', 'env-fallback-secret');

    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer env-admin-secret');
      return new Response(JSON.stringify({ status: 'OK' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    await expect(
      requestAdminAPI('/admin/provider/dmhy/fetch', { method: 'POST' }, { fetch: fetch as any })
    ).resolves.toMatchObject({ status: 'OK' });
  });

  it('requires an admin secret', async () => {
    vi.stubEnv('ADMIN_SECRET', '');
    vi.stubEnv('SECRET', '');

    await expect(
      requestAdminAPI('/admin/provider/dmhy/fetch', { method: 'POST' }, {})
    ).rejects.toThrow('ADMIN_SECRET');
  });
});
