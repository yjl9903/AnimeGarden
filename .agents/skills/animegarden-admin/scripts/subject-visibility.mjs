import { parseArgs } from 'node:util';

import { loadEnvironment } from '../../../../apps/server/src/env.ts';
import { requestAdminAPI } from '../../../../apps/server/src/manager/admin.ts';

const USAGE =
  'node subject-visibility.mjs <status|hide|restore> <subjectId> [--url <server-url>] [--secret <secret>]';

async function main() {
  loadEnvironment();
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      secret: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help) {
    console.log(USAGE);
    console.log('使用 Bangumi 条目 ID。默认连接线上 API，可用 --url 覆盖。');
    return;
  }

  const [action, rawId] = positionals;
  if (positionals.length !== 2 || !['status', 'hide', 'restore'].includes(action)) {
    throw new Error(USAGE);
  }

  // Match the positive PostgreSQL integer accepted by the admin route.
  const id = Number(rawId);
  if (!/^\d+$/.test(rawId) || id <= 0 || id > 2147483647) {
    throw new Error('请输入有效的 Bangumi 条目 ID（1 至 2147483647）。');
  }

  const readOnly = action === 'status';
  const isHidden = action === 'hide';
  const result = await requestAdminAPI(
    `/admin/subject/${id}`,
    {
      method: readOnly ? 'GET' : 'PATCH',
      body: readOnly ? undefined : JSON.stringify({ isHidden }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    },
    values
  );

  const subject = result?.subject;
  if (
    result?.status !== 'OK' ||
    subject?.id !== id ||
    typeof subject.isHidden !== 'boolean' ||
    (!readOnly && (subject.isHidden !== isHidden || typeof result.changed !== 'boolean'))
  ) {
    throw new Error('管理响应与请求的条目或状态不符，请用 status 核对。');
  }
  console.log(JSON.stringify({ status: result.status, subject, changed: result.changed }));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
