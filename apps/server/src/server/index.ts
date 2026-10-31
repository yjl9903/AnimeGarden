import { randomUUID } from 'node:crypto';

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { timeout } from 'hono/timeout';
import { prettyJSON } from 'hono/pretty-json';
import { serve } from '@hono/node-server';
import { HTTPException } from 'hono/http-exception';
import { Cron } from 'croner';

import { SupportProviders } from '@animegarden/client';

import type { System } from '../system/index.ts';

import { ResourcesJobCoordinator } from '../resources/jobs.ts';

import type { AppEnv } from './utils/hono.ts';

import { McpServer } from './mcp/index.ts';
import { defineUsersRoutes } from './routes/users.ts';
import { defineSubjectsRoutes } from './routes/subjects.ts';
import { defineResourcesRoutes } from './routes/resources.ts';
import { defineCollectionsRoutes } from './routes/collections.ts';
import { defineFeedRoutes } from './routes/feed.ts';
import { defineAdminRoutes } from './routes/admin/index.ts';
import { defineSitemapsRoutes } from './routes/sitemaps.ts';
import { defineRobotsRoutes } from './routes/robots.ts';
import {
  getResourcesQueryErrorResponse,
  getResourcesQueryErrorXml
} from './utils/resources-query.ts';

export * from './rss/index.ts';

export * from './sitemap/index.ts';

export * from './utils/etag.ts';

export interface ServerOptions {}

export interface ListenOptions {
  host?: string;

  port?: string | number;
}

export class Server {
  public readonly system: System;

  public readonly hono: Hono<AppEnv>;

  public constructor(system: System, options: ServerOptions = {}) {
    this.system = system;
    this.hono = new Hono();
  }

  public async listen(options: ListenOptions) {
    const host = options.host ?? '0.0.0.0';
    const port = options.port ? +options.port : 3000;

    const server = serve(
      {
        fetch: this.hono.fetch,
        hostname: host,
        port
      },
      (info) => {
        this.system.logger.info(`Start listening on http://${info.address}:${info.port}`);
      }
    );

    return new Promise<void>((res) => {
      server.addListener('close', () => res());
      server.addListener('error', (err) => {
        this.system.logger.error(err);
        process.exit(1);
      });
    });
  }
}

export interface ExecutorOptions {}

export class Executor extends Server {
  private readonly disposables: Array<() => void> = [];

  public readonly jobs: ResourcesJobCoordinator;

  public constructor(system: System) {
    super(system);

    this.jobs = new ResourcesJobCoordinator(system);
  }

  public async start() {
    this.system.logger.info('Start registering cron jobs');

    const fetching = SupportProviders.map(
      (provider) =>
        new Cron(`*/5 * * * *`, { timezone: 'Asia/Shanghai', protect: true }, async () => {
          try {
            this.jobs.queueFetch(provider);
          } catch (error) {
            this.system.logger.error(error);
          }
        })
    );

    const syncing = SupportProviders.map(
      (provider) =>
        new Cron(`0 * * * *`, { timezone: 'Asia/Shanghai', protect: true }, async () => {
          try {
            this.jobs.queueSync(provider, {
              start: 1,
              end: 10
            });
          } catch (error) {
            this.system.logger.error(error);
          }
        })
    );

    const calendar = new Cron(
      `17 * * * *`,
      { timezone: 'Asia/Shanghai', protect: true },
      async () => {
        try {
          await this.system.modules.subjects.updateCalendar();
        } catch (error) {
          this.system.logger.error(error);
        }
      }
    );

    this.disposables.push(() => {
      fetching.forEach((f) => f.stop());
      syncing.forEach((f) => f.stop());
      calendar.stop();
    });

    this.system.logger.info(`Finish registering ${fetching.length + syncing.length + 1} cron jobs`);
  }

  public async stop() {
    this.system.logger.info('Stop running cron jobs');
    for (const fn of this.disposables) {
      try {
        fn();
      } catch {}
    }
  }
}

function registerHono(sys: System, app: Hono<AppEnv>) {
  app.use('*', async (ctx, next) => {
    // Accept the shared client's legacy trace header while preferring an explicit request ID.
    const requestId =
      ctx.req.header('X-Request-Id') ?? ctx.req.header('X-Trace-Id') ?? randomUUID();
    const requestTimestamp = new Date();
    ctx.set('requestId', requestId);

    try {
      await next();
    } finally {
      ctx.res.headers.set('X-Request-Id', requestId);
      // API responses, including feeds and errors, are not search result pages.
      ctx.res.headers.set('X-Robots-Tag', 'noindex');
      ctx.res.headers.set('X-Request-Timestamp', requestTimestamp.toISOString());

      if (ctx.res.status >= 400) {
        ctx.res.headers.set('Cache-Control', 'no-store');
      }

      const responseTimestamp = ctx.get('responseTimestamp') ?? sys.modules?.providers?.timestamp;
      if (responseTimestamp && !Number.isNaN(responseTimestamp.getTime())) {
        ctx.res.headers.set('X-Response-Timestamp', responseTimestamp.toISOString());
      }

      const contentType = ctx.res.headers.get('content-type');
      if (contentType && contentType.toLowerCase().startsWith('application/json')) {
        ctx.res.headers.set('Content-Type', 'application/json; charset=utf-8');
      }
    }
  });
  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'HEAD', 'PUT', 'POST', 'DELETE', 'PATCH', 'OPTIONS'],
      exposeHeaders: ['ETag', 'X-Request-Id', 'X-Request-Timestamp', 'X-Response-Timestamp']
    })
  );
  app.use('*', prettyJSON());
  app.use(
    '*',
    logger((message: string, ...rest: string[]) => {
      return sys.logger.info(message, ...rest);
    })
  );

  app.use('*', async (ctx, next) => {
    if (
      ctx.req.path === '/health' ||
      ctx.req.path === '/robots.txt' ||
      ctx.req.path === '/.well-known/mcp/server-card.json'
    ) {
      await next();
    } else {
      await sys.initialize();
      await next();
    }
  });

  app.get('/', async (c) => {
    const timestamp = new Date(sys.modules.providers.timestamp);
    const siteUrl = `https://${sys.options.site ?? 'animes.garden'}`;
    c.set('responseTimestamp', timestamp);

    return c.json({
      status: 'OK',
      timestamp: timestamp.toISOString(),
      providers: Object.fromEntries(sys.modules.providers.providers),
      // Point discovery links to the existing documentation on the Web site.
      links: {
        openapi: `${siteUrl}/openapi.json`,
        llms: `${siteUrl}/llms.txt`
      }
    });
  });

  app.get('/health', async (c) => {
    const timestamp = new Date(sys.modules.providers.timestamp);
    c.set('responseTimestamp', timestamp);

    return c.json({
      status: 'OK',
      timestamp: timestamp.toISOString(),
      providers: Object.fromEntries(sys.modules.providers.providers)
    });
  });

  const requestTimeout = timeout(60 * 1000, () => {
    return new HTTPException(408, {
      res: new Response(
        JSON.stringify({
          status: 'ERROR',
          message: 'Request timeout after waiting 60 seconds. Please try again later.'
        }),
        { status: 408 }
      )
    });
  });
  app.use('*', requestTimeout);

  // Bind routes
  defineRobotsRoutes(app);
  defineUsersRoutes(sys, app);
  defineSubjectsRoutes(sys, app);
  defineResourcesRoutes(sys, app);
  defineCollectionsRoutes(sys, app);
  defineFeedRoutes(sys, app);
  defineSitemapsRoutes(sys, app);

  // Handle errors
  app.onError((error, c) => {
    if (error instanceof HTTPException) {
      return error.getResponse();
    }

    // TODO: 优化错误处理
    const queryError = getResourcesQueryErrorResponse(error);
    if (queryError) {
      c.res.headers.set('Cache-Control', 'no-store');

      if (c.req.path.endsWith('/feed.xml')) {
        c.res.headers.set('Content-Type', 'application/xml; charset=UTF-8');
        return c.body(getResourcesQueryErrorXml(queryError.message), queryError.status);
      }

      return c.json(
        {
          status: 'ERROR',
          message: queryError.message
        },
        queryError.status
      );
    }

    sys.logger.error(error);

    return c.json({ status: 'ERROR' }, 500);
  });

  process.on('uncaughtException', (err) => {
    sys.logger.error(err);
  });

  process.on('unhandledRejection', (err) => {
    sys.logger.error(err);
  });

  return app;
}

function registerMcp(sys: System, app: Hono<AppEnv>) {
  app.get('/.well-known/mcp/server-card.json', async (c) => {
    return c.redirect(
      `https://${sys.options.site ?? 'animes.garden'}/.well-known/mcp/server-card.json`,
      302
    );
  });

  app.all('/mcp', async (c) => {
    // Isolate SDK state and JSON-RPC ids between clients.
    return new McpServer(sys).handleRequest(c);
  });
}

export async function makeServer(sys: System, options: ServerOptions) {
  const server = new Server(sys, options);

  registerHono(sys, server.hono);
  defineAdminRoutes(sys, server.hono);
  registerMcp(sys, server.hono);

  return server;
}

export async function makeExecutor(sys: System, options: ExecutorOptions) {
  const executor = new Executor(sys);

  registerHono(sys, executor.hono);
  defineAdminRoutes(sys, executor.hono, executor.jobs);

  return executor;
}
