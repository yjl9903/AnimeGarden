import type { Context } from 'hono';

import { type ProviderType, SupportProviders, parseURLSearch } from '@animegarden/client';

import type { System } from '../../system/index.ts';
import type { FoundResource } from '../../resources/query.ts';

import { memo } from '../../utils/index.ts';
import { type Provider, ScraperProviders } from '../../providers/index.ts';

import { defineHandler, isEnable } from '../utils/hono.ts';
import { MAX_DETAIL_CACHE_COUNT } from '../constants.ts';
import { safeEtag as etag } from '../utils/etag.ts';
import { assertResourcesPagination } from '../utils/resources-query.ts';

export const defineResourcesRoutes = defineHandler((sys, app) => {
  async function listResources(ctx: Context, sys: System, provider?: ProviderType) {
    const url = new URL(ctx.req.url);
    // sys.logger.info(`Receive search params: ${url.search}`);

    const { pagination, filter } = parseURLSearch(
      url.searchParams,
      await ctx.req.json<Parameters<typeof parseURLSearch>[1]>().catch(() => undefined)
    );

    // Honor the page path param in routes like /resources/:page and /resources/:provider/:page.
    // Keep the parsed query/body/default page unless the entire path param is decimal digits.
    const pageParam = ctx.req.param('page');
    if (pageParam && !/\D/.test(pageParam)) {
      const page = Number(pageParam);
      if (Number.isInteger(page) && page >= 1) {
        pagination.page = page;
      }
    }

    assertResourcesPagination(pagination);

    if (provider) {
      filter.provider = provider;
    }

    const resp = await sys.modules.resources.query.find(filter, pagination);

    const enableTracker = isEnable(ctx, 'tracker');
    const enableMetadata = isEnable(ctx, 'metadata');
    const internal = isEnable(ctx, 'internal');

    ctx.res.headers.set('Cache-Control', `public, max-age=${5 * 60}`);

    return ctx.json({
      status: 'OK',
      ...resp,
      resources: resp.resources.map(({ tracker, metadata, isDetailHidden, ...resource }) => ({
        ...resource,
        ...(enableTracker && { tracker }),
        ...(enableMetadata && { metadata }),
        ...(internal && { isDetailHidden })
      }))
    });
  }

  const findProviderDetail = memo(
    async (sys: System, provider: Provider, path: string) => {
      const detailURL = await provider.getDetailURL(sys, path);
      if (!detailURL) {
        return {
          status: 'ERROR' as const,
          message: `Unknown detail id: ${provider.name} ${path}`
        };
      }

      const { providerId, href } = detailURL;
      const resp = await sys.modules.resources.details.getByProviderId(
        provider.name,
        providerId,
        () => provider.fetchResourceDetail(sys, href)
      );

      if (!resp.resource) {
        return {
          status: 'ERROR' as const,
          message: `Unknown detail id: ${provider.name} ${path}`
        };
      }

      return {
        status: 'OK' as const,
        ...resp
      };
    },
    {
      getKey: (_sys, provider, path) => provider.name + ':' + path,
      expirationTtl: 60 * 60 * 1000,
      maxSize: MAX_DETAIL_CACHE_COUNT,
      autoStartGC: true,
      cacheErrors: false
    }
  );

  /** Keep internal flags out of public detail responses without modifying cached objects. */
  function sendDetail<T extends { resource: FoundResource; duplicatedId?: number | null }>(
    c: Context,
    resp: T
  ) {
    c.header('Cache-Control', `public, max-age=${24 * 60 * 60}`);
    if (isEnable(c, 'internal')) {
      return c.json({ status: 'OK', ...resp });
    }

    const {
      duplicatedId,
      resource: { isDetailHidden, ...resource },
      ...rest
    } = resp;

    return c.json({ status: 'OK', ...rest, resource });
  }

  app
    .all('/resources', etag(), (c) => {
      return listResources(c, sys);
    })
    .all('/resources/', etag(), (c) => {
      return listResources(c, sys);
    });

  for (const provider of SupportProviders) {
    app
      .all(`/resources/${provider}`, etag(), (c) => {
        return listResources(c, sys, provider);
      })
      .all(`/resources/${provider}/`, etag(), (c) => {
        return listResources(c, sys, provider);
      })
      .all(`/resources/${provider}/:page`, etag(), (c) => {
        return listResources(c, sys, provider);
      })
      .on('GET', [`/resource/${provider}/:id`, `/detail/${provider}/:id`], etag(), async (c) => {
        const resp = await findProviderDetail(
          sys,
          ScraperProviders.get(provider)!,
          c.req.param('id')
        );

        if (resp.status === 'ERROR') {
          c.res.headers.set('Cache-Control', 'no-store');
          return c.json({ ...resp }, 404);
        }

        return sendDetail(c, resp);
      });
  }

  // Register provider routes first so names such as "dmhy" are not consumed as page params.
  app.all('/resources/:page', etag(), (c) => {
    return listResources(c, sys);
  });

  app.get('/detail/infohash/:hash', etag(), async (c) => {
    const raw = c.req.param('hash') ?? '';
    const infoHash = raw.trim();
    const upper = infoHash.toUpperCase();
    const isHex = /^[0-9A-F]{40}$/.test(upper);
    const isBase32 = /^[A-Z2-7]{32}$/.test(upper);

    if (!infoHash || (!isHex && !isBase32)) {
      c.res.headers.set('Cache-Control', 'no-store');

      return c.json(
        {
          status: 'ERROR',
          message: `Invalid info hash: ${infoHash || raw}`,
          resource: undefined,
          detail: undefined,
          isDeleted: false,
          duplicatedId: undefined
        },
        400
      );
    }

    const resp = await sys.modules.resources.details.getByInfoHash(infoHash);

    if (!resp.resource) {
      c.res.headers.set('Cache-Control', 'no-store');

      return c.json(
        {
          status: 'ERROR',
          message: `Unknown detail info hash: ${infoHash}`,
          ...resp
        },
        404
      );
    }

    return sendDetail(c, resp);
  });

  return app;
});
