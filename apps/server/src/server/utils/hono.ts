import type { Context, Hono } from 'hono';

import type { System } from '../../system/index.ts';

export type AppVariables = {
  requestId: string;

  responseTimestamp: Date | undefined | null;
};

export type AppEnv = {
  Bindings: {};

  Variables: AppVariables;
};

export function defineHandler(handler: (system: System, app: Hono<AppEnv>) => Hono<AppEnv>) {
  return handler;
}

/** Reads a boolean query parameter using the resource API's accepted values. */
export function isEnable(ctx: Context, key: string) {
  const value = ctx.req.query(key);
  return value !== undefined && ['true', 'yes', 'on'].includes(value.toLowerCase());
}
