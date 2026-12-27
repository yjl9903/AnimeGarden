import type { Subject } from '../../schema/index.ts';

import { defineHandler, isEnable } from '../utils/hono.ts';
import { safeEtag as etag } from '../utils/etag.ts';

/** Keep the public list and single-subject response on the same fields. */
function publicSubject({ id, name, search }: Subject) {
  return { id, name, search };
}

export const defineSubjectsRoutes = defineHandler((sys, app) =>
  app
    .get('/subjects', etag(), (c) => {
      c.res.headers.set('Cache-Control', `public, max-age=${24 * 60 * 60}`);
      return c.json({
        status: 'OK',
        subjects: sys.modules.subjects.activeSubjects.map(publicSubject)
      });
    })
    .get('/subject/:id{[0-9]+}', etag(), (c) => {
      // Direct lookups include archived subjects, unlike the active list.
      const subject = sys.modules.subjects.getSubject(Number(c.req.param('id')));
      if (!subject) {
        c.header('Cache-Control', 'no-store');
        return c.json(
          {
            status: 'ERROR',
            code: 'SUBJECT_NOT_FOUND',
            message: 'Subject not found.'
          },
          404
        );
      }

      const internal = isEnable(c, 'internal');
      c.header('Cache-Control', internal ? 'no-store' : 'public, max-age=3600');
      return c.json({
        status: 'OK',
        subject: {
          ...publicSubject(subject),
          ...(internal && { isHidden: subject.isHidden })
        }
      });
    })
);
