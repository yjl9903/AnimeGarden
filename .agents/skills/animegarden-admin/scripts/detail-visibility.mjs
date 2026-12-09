import { parseArgs } from 'node:util';

import { SupportProviders } from '@animegarden/client';
import { loadEnvironment } from '../../../../apps/server/src/env.ts';
import { requestAdminAPI } from '../../../../apps/server/src/manager/admin.ts';

const USAGE =
  'node detail-visibility.mjs <status|hide|restore> <provider> <providerId> [--url <server-url>] [--secret <secret>]';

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
    console.log('默认连接 manager 使用的线上 API，可用 --url 覆盖。');
    return;
  }

  const [action, provider, providerId] = positionals;
  if (positionals.length !== 3 || !['status', 'hide', 'restore'].includes(action)) {
    throw new Error(USAGE);
  }
  if (!SupportProviders.includes(provider)) {
    throw new Error(`来源须为 ${SupportProviders.join('、')}。`);
  }
  if (!providerId.trim() || providerId === '.' || providerId === '..') {
    throw new Error('需要规范的 providerId。');
  }
  if (provider === 'dmhy' && !/^\d+$/.test(providerId)) {
    throw new Error('DMHY 使用数字 providerId，例如旧链接中的 123_title.html 对应 123。');
  }

  const readOnly = action === 'status';
  const hidden = action === 'hide';
  const result = await requestAdminAPI(
    `/admin/resources/${provider}/${encodeURIComponent(providerId)}/detail`,
    {
      method: readOnly ? 'GET' : 'PATCH',
      body: readOnly ? undefined : JSON.stringify({ isDetailHidden: hidden }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000)
    },
    values
  );

  if (
    result?.status !== 'OK' ||
    result.provider !== provider ||
    result.providerId !== providerId ||
    typeof result.detail?.isDetailHidden !== 'boolean' ||
    (!readOnly && result.detail.isDetailHidden !== hidden)
  ) {
    throw new Error('管理响应与请求的资源或状态不符，请用 status 核对。');
  }
  console.log(
    JSON.stringify({ status: result.status, provider, providerId, detail: result.detail })
  );
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
