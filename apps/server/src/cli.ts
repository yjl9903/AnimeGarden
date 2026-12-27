import fs from 'fs-extra';
import path from 'path';
import { breadc } from 'breadc';
import { setGlobalDispatcher, EnvHttpProxyAgent } from 'undici';

import { SupportProviders } from '@animegarden/client';

import packageJson from '../package.json' with { type: 'json' };

import { loadEnvironment } from './env.ts';
import { makeServer, makeExecutor } from './server/index.ts';
import { type SystemOptions, makeSystem } from './system/index.ts';
import { parseAdminPatchArguments, requestAdminAPI } from './manager/admin.ts';

loadEnvironment();

const { description, version } = packageJson;

export const app = breadc('animegarden-manager', { description, version })
  .option('--secret <string>', 'Admin auth secret (defaults to ADMIN_SECRET or SECRET)')
  .option('--postgres-uri <string>', 'Postgres connection URI')
  .option('--redis-uri <string>', 'Redis connection URI');

async function initialize(options: SystemOptions) {
  if (!options.secret) {
    options.secret = process.env.ADMIN_SECRET ?? process.env.SECRET;
  }
  if (!options.postgresUri) {
    options.postgresUri = process.env.POSTGRES_URI ?? process.env.DATABASE_URI;
  }
  if (!options.redisUri) {
    options.redisUri = process.env.REDIS_URI;
  }
  if (!options.site) {
    options.site = process.env.APP_HOST;
  }

  if (process.env.KEEPSHARE_ID) {
    options.keepshare = process.env.KEEPSHARE_ID;
  }
  if (process.env.TELEGRAM_TOKEN) {
    if (!options.telegram) {
      options.telegram = {};
    }
    options.telegram.token = process.env.TELEGRAM_TOKEN;
  }
  if (process.env.TELEGRAM_CHAT_ID) {
    if (!options.telegram) {
      options.telegram = {};
    }
    options.telegram.chatId = process.env.TELEGRAM_CHAT_ID;
  }

  try {
    return await makeSystem(options);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

// MARK: Server

app
  .command('start', 'Start Anime Garden server')
  .option('--site <site>', 'Web site host')
  .option('--host <ip>', 'Listen host')
  .option('--port <port>', 'Listen port')
  .option('--cron-url <url>', 'Private cron HTTP origin (defaults to CRON_URL)')
  .action(async (options) => {
    const sys = await initialize({
      ...options,
      profile: 'server',
      cronUrl: options.cronUrl ?? process.env.CRON_URL
    });
    sys.initialize(); // async initializing system

    const server = await makeServer(sys, {});

    const host = options.host ?? process.env.HOST;
    const port = options.port ?? process.env.PORT;
    await server.listen({ host, port });
  });

app
  .command('cron', 'Start Anime Garden cron jobs executor')
  .option('--site <site>', 'Web site host')
  .option('--host <ip>', 'Listen host')
  .option('--port <port>', 'Listen port')
  .option('--[no-]listen', 'Enable server listening', { default: true })
  .option('--[no-]import', 'Import bangumi data', { default: true })
  .action(async (options) => {
    const sys = await initialize({
      ...options,
      profile: 'cron'
    });
    const executor = await makeExecutor(sys, {});

    const initializing = sys.initialize();

    let listening: Promise<void> | undefined = undefined;
    if (options.listen) {
      const host = options.host ?? process.env.HOST;
      const port = options.port ?? process.env.PORT;
      listening = executor.listen({ host, port });
    }

    if (options.import) {
      await initializing;
      await sys.import();
    }

    await executor.start();

    await listening;
  });

// MARK: Admin

for (const provider of SupportProviders) {
  app
    .command(`admin fetch ${provider}`, `Invoke server fetching ${provider} resources`)
    .option('--url <url>', 'API Base URL')
    .action(async (options) => {
      const resp = await requestAdminAPI(
        `/admin/provider/${provider}/fetch`,
        { method: 'POST' },
        options
      );
      console.log(resp);
    });
}

for (const provider of SupportProviders) {
  app
    .command(`admin sync ${provider}`, `Invoke server syncing ${provider} resources`)
    .option('--url <url>', 'API Base URL')
    .option('--start <page>', 'Start page')
    .option('--end <page>', 'End page')
    .action(async (options) => {
      // Omit absent bounds so the server applies its default page range.
      const range = new URLSearchParams();
      if (options.start !== undefined) range.set('start', options.start);
      if (options.end !== undefined) range.set('end', options.end);
      const resp = await requestAdminAPI(
        `/admin/provider/${provider}/sync${range.size ? `?${range}` : ''}`,
        { method: 'POST' },
        options
      );
      console.log(resp);
    });
}

app
  .command('admin patch <provider> <provider-id>', 'Manually patch one resource')
  .option('--subject <subject-id>', 'Set the Bangumi subject id (omit to keep the current binding)')
  .option(
    '--detail <boolean>',
    'Show (true) or hide (false) the Web detail page (omit to keep its visibility)'
  )
  .option('--force', 'Force refetch and update the resource detail')
  .option('--url <url>', 'API Base URL')
  .action(async (provider, providerId, options) => {
    const resource = parseAdminPatchArguments(provider, providerId, options);
    const resp = await requestAdminAPI(
      `/admin/resource/${resource.provider}/${encodeURIComponent(resource.providerId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(resource.patch)
      },
      options
    );
    console.log(resp);
  });

app
  .command('telegram push', 'Manually push telegram channel messages')
  .option('--resource <...key>', 'Push specified resource message, e.g. dmhy:123 or dmhy/123')
  .option('--subject <...id>', 'Push resource messages with subject id')
  .option('--force', 'Force re-push sent telegram messages')
  .action(async (options) => {
    const sys = await initialize({
      ...options,
      profile: 'cli'
    });
    try {
      await sys.initialize();

      if (options.resource && options.resource.length > 0) {
        for (const key of options.resource) {
          const { provider, providerId } = parseTelegramResourceSpecifier(key);
          await sys.modules.push.pushResourceMessageByProviderId(provider, providerId, {
            force: options.force
          });
        }
        return;

        function parseTelegramResourceSpecifier(value: string) {
          const match = /^([^:/]+)[:/](.+)$/.exec(value);
          if (!match) {
            throw new Error(
              'Expected --resource format: provider:provider_id or provider/provider_id'
            );
          }

          const provider = match[1];
          const providerId = match[2];
          if (!SupportProviders.includes(provider as any)) {
            throw new Error(`Unsupported resource provider "${provider}"`);
          }
          if (!providerId) {
            throw new Error('Resource provider_id is empty');
          }

          return {
            provider: provider as (typeof SupportProviders)[number],
            providerId
          };
        }
      }

      if (options.subject && options.subject.length > 0) {
        for (const id of options.subject) {
          const subjectId = Number(id);
          if (!Number.isInteger(subjectId) || subjectId <= 0) {
            console.log('Expected --subject to be a positive integer bgm id', id);
            continue;
          }
          await sys.modules.push.pushSubjectResourceMessages(subjectId, {
            force: options.force
          });
        }
        return;
      }

      throw new Error('Expected --resource or --subject');
    } finally {
      await sys.close();
    }
  });

// MARK: Migration

app.command('migrate', 'Migrate Postgres database schema').action(async (options) => {
  const { migrateDrizzle } = await import('./connect/migrate.ts');
  const sys = await initialize({
    ...options,
    profile: 'cli'
  });
  await migrateDrizzle(sys);
  await sys.close();
});

app
  .command('fetch dmhy', 'Fetch resources from dmhy')
  .option('--start <number>', 'Fetch resources start from page', { default: '1', cast: Number })
  .option('--end <number>', 'Fetch resources end before page')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .option('--out-dir <dir>', 'Fetched output dir')
  .action(async (options) => {
    const outDir = path.join(options.outDir ?? './output/', 'dmhy');
    await fs.ensureDir(outDir);

    const { fetchDmhyPage } = await import('@animegarden/scraper');
    const start = options.start;
    const end = options.end ? +options.end : start + 1;
    for (let i = start; i < end; i++) {
      console.log(`Fetching dmhy page ${i}`);
      const resp = await fetchDmhyPage(fetch, { page: i, retry: options.retry });
      if (resp.length === 0) break;
      fs.writeFileSync(path.join(outDir, i + '.json'), JSON.stringify(resp, null, 2), 'utf-8');
    }
  });

app
  .command('fetch moe', 'Fetch resources from moe')
  .option('--start <number>', 'Fetch resources start from page', { default: '1', cast: Number })
  .option('--end <number>', 'Fetch resources end before page')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .option('--out-dir <dir>', 'Fetched output dir')
  .action(async (options) => {
    const outDir = path.join(options.outDir ?? './output/', 'moe');
    await fs.ensureDir(outDir);

    const { fetchMoePage } = await import('@animegarden/scraper');
    const start = options.start;
    const end = options.end ? +options.end : start + 1;
    for (let i = start; i < end; i++) {
      console.log(`Fetching moe page ${i}`);
      const resp = await fetchMoePage(fetch, { page: i, retry: options.retry });
      if (resp.length === 0) break;
      fs.writeFileSync(path.join(outDir, i + '.json'), JSON.stringify(resp, null, 2), 'utf-8');
    }
  });

app
  .command('fetch mikan', 'Fetch resources from mikan')
  .option('--start <number>', 'Fetch resources start from page', { default: '1', cast: Number })
  .option('--end <number>', 'Fetch resources end before page')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .option('--out-dir <dir>', 'Fetched output dir')
  .action(async (options) => {
    const outDir = path.join(options.outDir ?? './output/', 'mikan');
    await fs.ensureDir(outDir);

    const { fetchMikanPage } = await import('@animegarden/scraper');
    const start = options.start;
    const end = options.end ? +options.end : start + 1;
    for (let i = start; i < end; i++) {
      console.log(`Fetching mikan page ${i}`);
      const resp = await fetchMikanPage(fetch, { page: i, retry: options.retry });
      if (resp.length === 0) break;
      fs.writeFileSync(path.join(outDir, i + '.json'), JSON.stringify(resp, null, 2), 'utf-8');
    }
  });

app
  .command('fetch ani', 'Fetch resources from ANi')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .option('--out-dir <dir>', 'Fetched output dir')
  .action(async (options) => {
    const outDir = path.join(options.outDir ?? './output/', 'ani');
    await fs.ensureDir(outDir);

    const { fetchLastestANi } = await import('@animegarden/scraper');
    const resp = await fetchLastestANi(fetch);
    fs.writeFileSync(path.join(outDir, 'latest.json'), JSON.stringify(resp, null, 2), 'utf-8');
  });

app.command('import tags', 'Import tags from anipar (WIP)').action(async (options) => {
  const sys = await initialize({
    ...options,
    profile: 'cli'
  });
  await sys.initialize();
  await sys.modules.tags.importFromAnipar();
  await sys.close();
});

app.command('import subjects', 'Import subjects from bgmd').action(async (options) => {
  const sys = await initialize({
    ...options,
    profile: 'cli'
  });
  await sys.initialize();
  await sys.modules.subjects.importFromBgmd();
  await sys.modules.subjects.updateCalendar();
  await sys.close();
});

app
  .command('import resources <dir>', 'Import local resources data (WIP)')
  .option('--start <page>', 'Import resources from page (inclusive)', {
    cast: (v) => (v ? +v : undefined)
  })
  .option('--end <page>', 'Import resources to page (inclusive)', {
    cast: (v) => (v ? +v : undefined)
  })
  .option('--batch-size <size>', 'JSON files per batch', { default: '10', cast: Number })
  .action(async (dir, options) => {
    const sys = await initialize({
      ...options,
      profile: 'cli'
    });

    try {
      await sys.initialize();
      const { runImportResources } = await import('./resources/import.ts');
      await runImportResources(sys, {
        dir,
        start: options.start,
        end: options.end,
        batchSize: options.batchSize
      });
    } finally {
      await sys.close();
    }
  });

// MARK: utils
app
  .command('detail dmhy <url>', 'Fetch resource detail from dmhy')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .action(async (url, options) => {
    const { fetchDmhyDetail } = await import('@animegarden/scraper');
    const resp = await fetchDmhyDetail(fetch, url, { retry: options.retry });
    console.log(resp);
    return resp;
  });

app
  .command('detail moe <id>', 'Fetch resource detail from moe')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .action(async (id, options) => {
    const { fetchMoeDetail } = await import('@animegarden/scraper');
    const resp = await fetchMoeDetail(fetch, id, { retry: options.retry });
    console.log(resp);
    return resp;
  });

app
  .command('detail mikan <id>', 'Fetch resource detail from mikan')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .action(async (id, options) => {
    const { fetchMikanDetail } = await import('@animegarden/scraper');
    const resp = await fetchMikanDetail(fetch, id, { retry: options.retry });
    console.log(resp);
    return resp;
  });

app
  .command('detail ani <id>', 'Fetch resource detail from ANi')
  .option('--retry <count>', 'Request retry times', { default: '5', cast: Number })
  .action(async (id, options) => {
    const { fetchANiDetail } = await import('@animegarden/scraper');
    const resp = await fetchANiDetail(fetch, id, { retry: options.retry });
    console.log(resp);
    return resp;
  });

// MARK: main

async function main() {
  setGlobalDispatcher(new EnvHttpProxyAgent());
  await app.run(process.argv.slice(2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
