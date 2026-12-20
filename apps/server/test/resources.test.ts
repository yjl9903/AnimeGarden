import { drizzle, type RemoteCallback } from 'drizzle-orm/pg-proxy';
import { describe, expect, it, vi } from 'vitest';

import { ResourcesModule, shouldOverwriteSubjectId } from '../src/resources';

it('groups both BTIH encodings once and re-elects a preferred source despite old markers', async () => {
  const prefix = 'magnet:?xt=urn:btih:';
  const hex = '334edb661d53c95231b1385eed8927c9c766b92a';
  const base32 = 'GNHNWZQ5KPEVEMNRHBPO3CJHZHDWNOJK';
  const rows = [
    [1, 'moe', prefix + hex.toUpperCase(), '2026-01-01', null, false],
    [2, 'dmhy', prefix + base32.toLowerCase(), '2026-01-02', 1, false]
  ];
  const execute = vi
    .fn<RemoteCallback>()
    .mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rows })
    .mockResolvedValue({ rows: [] });
  const module = new ResourcesModule({ database: drizzle(execute) } as any);

  expect(await module.maintainDuplicatedResources([1, 2])).toEqual({
    attached: [1],
    detached: [2]
  });
  const queries = execute.mock.calls.filter(([sql]) => sql.includes('"magnet" in ('));
  expect(queries).toHaveLength(1);
  expect(queries[0][1]).toEqual([
    false,
    prefix + hex,
    prefix + hex.toUpperCase(),
    prefix + base32,
    prefix + base32.toLowerCase()
  ]);
});

describe('resource subject id upsert policy', () => {
  it('preserves an existing subject id when re-indexing has no match by default', () => {
    expect(shouldOverwriteSubjectId(123, null)).toBe(false);
    expect(shouldOverwriteSubjectId(123, undefined)).toBe(false);
  });

  it('allows an existing subject id to be cleared when explicitly requested', () => {
    expect(shouldOverwriteSubjectId(123, null, true)).toBe(true);
    expect(shouldOverwriteSubjectId(123, undefined, true)).toBe(false);
  });

  it('still writes newly matched and changed subject ids', () => {
    expect(shouldOverwriteSubjectId(null, 123)).toBe(true);
    expect(shouldOverwriteSubjectId(123, 456)).toBe(true);
    expect(shouldOverwriteSubjectId(123, 123)).toBe(false);
  });
});

describe('manual resource patches', () => {
  function createModule(subjectId: number | null, isDetailHidden = false) {
    const row = {
      id: 1,
      provider: 'dmhy',
      providerId: '723509',
      title: 'resource',
      subjectId,
      isDetailHidden
    };
    const read = vi.fn().mockImplementation(async () => [{ ...row }]);
    const set = vi.fn((fields) => ({
      where: () => ({
        returning: async () => {
          for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) Object.assign(row, { [key]: value });
          }
          return [{ ...row }];
        }
      })
    }));
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ for: read }) }) }),
      update: vi.fn(() => ({ set }))
    };
    const module = new ResourcesModule({
      database: { transaction: (fn: Function) => fn(tx) },
      options: {}
    } as any);
    return { module, database: tx, set, read };
  }

  it('stores subject and visibility together, preserves omitted values and reports idempotent patches', async () => {
    const { module, set, read } = createModule(null);
    const patch = (fields: Parameters<typeof module.patchResource>[2]) =>
      module.patchResource('dmhy', '723509', fields);
    expect(await patch({ subjectId: 200, isDetailHidden: true })).toMatchObject({
      changed: true,
      previous: { subjectId: null, isDetailHidden: false },
      resource: { subjectId: 200, isDetailHidden: true }
    });
    expect(await patch({ subjectId: 300 })).toMatchObject({ resource: { isDetailHidden: true } });
    expect(await patch({ isDetailHidden: true })).toMatchObject({ changed: false });
    expect(await patch({ isDetailHidden: false })).toMatchObject({
      changed: true,
      resource: { subjectId: 300, isDetailHidden: false }
    });
    read.mockResolvedValueOnce([]);
    expect(await patch({ isDetailHidden: true })).toBeUndefined();
    expect(set).toHaveBeenCalledTimes(3);
  });

  it('updates only the subject id and reports the previous value', async () => {
    const { module, set } = createModule(100);

    const result = await module.patchResource('dmhy', '723509', { subjectId: 200 });

    expect(set).toHaveBeenCalledWith({ subjectId: 200 });
    expect(result).toMatchObject({
      changed: true,
      previous: { subjectId: 100 },
      resource: { providerId: '723509', subjectId: 200 }
    });
  });

  it('does not issue an update when the subject id is unchanged', async () => {
    const { module, database } = createModule(200);

    const result = await module.patchResource('dmhy', '723509', { subjectId: 200 });

    expect(database.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({ changed: false, previous: { subjectId: 200 } });
  });

  it('looks up the resource without updating subject id for a force-only patch', async () => {
    const { module, database } = createModule(null);

    const result = await module.patchResource('dmhy', '723509', { force: true });

    expect(database.update).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      changed: false,
      previous: { subjectId: null },
      resource: { subjectId: null }
    });
  });
});
