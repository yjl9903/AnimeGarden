import type { System } from '../../system/index.ts';
import type { Subject } from '../../schema/index.ts';

import { memo } from '../../utils/index.ts';

import { defineHandler } from '../utils/hono.ts';

export const defineSitemapsRoutes = defineHandler((sys, app) => {
  const fetchMonth = memo(
    async (sys: System, year: number, month: number) => {
      return await sys.database.query.resources.findMany({
        columns: {
          id: true,
          provider: true,
          providerId: true,
          fetchedAt: true
        },
        where: (resources, { and, eq, isNull, gte, lt }) =>
          and(
            eq(resources.isDeleted, false),
            eq(resources.isDetailHidden, false),
            isNull(resources.duplicatedId),
            gte(resources.createdAt, getShanghai(year, month, 1)),
            lt(resources.createdAt, getShanghai(year, month + 1, 1))
          )
      });
    },
    {
      getKey: (_, year, month) => year + ':' + month,
      expirationTtl: 60 * 60 * 1000,
      maxSize: 100
    }
  );

  return app
    .get('/sitemaps/subjects', async (c) => {
      return c.json({
        status: 'OK',
        subjects: sys.modules.subjects.subjects
          .filter((sub) => !sub.isHidden)
          .sort(compareSubjectsByActivedAt)
          .map((sub) => ({ id: sub.id, activedAt: sub.activedAt, isArchived: sub.isArchived }))
      });
    })
    .get('/sitemaps/:year{[0-9]+}/:month{[0-9]+}', async (c) => {
      const now = new Date();
      const params = c.req.param();
      const year = +params.year;
      const month = +params.month;

      try {
        if (2020 <= year && year <= now.getFullYear()) {
          if (1 <= month && month <= (year < now.getFullYear() ? 12 : now.getMonth() + 1)) {
            const resources = await fetchMonth(sys, year, month);

            return c.json({
              status: 'OK',
              count: resources.length,
              resources
            });
          }
        }
      } catch (error) {
        sys.logger.error(error);

        return c.json({ status: 'ERROR', resources: [] }, 500);
      }

      return c.json({ status: 'ERROR', resources: [] });
    });
});

/** Sort dated subjects newest-first and keep undated subjects stable at the end by id. */
export function compareSubjectsByActivedAt(
  lhs: Pick<Subject, 'id' | 'activedAt'>,
  rhs: Pick<Subject, 'id' | 'activedAt'>
) {
  const dateDiff =
    (rhs.activedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
    (lhs.activedAt?.getTime() ?? Number.NEGATIVE_INFINITY);
  return dateDiff || rhs.id - lhs.id;
}

function getShanghai(year: number, month: number, day: number) {
  // 创建一个 UTC 时间的 Date 对象
  const utcDate = new Date(Date.UTC(year, month - 1, day));

  // 使用上海时区偏移时间，计算对应的 Date 对象
  const shanghaiOffset = 8 * 60; // UTC+8 的分钟偏移
  const shanghaiTime = new Date(utcDate.getTime() - shanghaiOffset * 60 * 1000);

  return shanghaiTime;
}
