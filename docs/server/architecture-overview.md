# @animegarden/server 架构总览

检查日期：2026-05-08

## 定位

`apps/server` 是 AnimeGarden 的后端应用。它同时提供 HTTP API、RSS / sitemap、MCP、资源抓取与同步任务、资源详情回填、Telegram 推送和数据库迁移 CLI。部署上主要分为普通 `server` 和 `cron` 两类进程；代码上二者复用同一套 `System`、模块和 Hono 路由。

## 启动链路

| 入口 | 代码 | 职责 |
| --- | --- | --- |
| `cli start` | `src/cli.ts` -> `makeSystem()` -> `makeServer()` | 启动普通 Hono 服务，profile 为 `server` |
| `cli cron` | `src/cli.ts` -> `makeSystem()` -> `makeExecutor()` | 注册资源 fetch / sync cron，可选监听 HTTP |
| `migrate` | `src/cli.ts` -> `connect/migrate.ts` | 执行 Drizzle 迁移 |
| `telegram push` | `src/cli.ts` -> `modules.push` | 手动推送指定资源或 subject |

创建 `System` 时必须显式传入 `profile`。`start` 传 `server`，`cron` 传 `cron`，迁移、导入和手动推送命令传 `cli`。

`makeSystem()` 负责连接 Postgres、配置 Redis client、注册模块，并按 `profile` 配置连接参数。普通 `server` 进程会额外创建 `resources-slow` 数据库连接，用于资源慢查询隔离。Redis 是松耦合依赖：配置 `redisUri` 后会后台连接和订阅，连接失败不阻塞服务启动，并会定期重试。

## 核心运行模型

`System` 是后端的应用容器，位于 `src/system/`。它负责：

- 保存数据库、Redis、logger、运行选项和模块实例。
- 统一执行模块 `initialize()`、`import()`、`refresh()`。
- 在 `cron` 与普通 `server` 之间通过 Redis 发布资源变更通知；Redis 离线期间通知和 Redis 缓存会降级为不可用，主进程继续运行。

模块都继承 `src/system/module.ts` 的 `Module`，当前注册模块包括 `providers`、`users`、`teams`、`resources`、`collections`、`tags`、`subjects`、`feed`、`push`。

## HTTP 与任务入口

Hono 入口在 `src/server/index.ts`。`registerHono()` 统一绑定：

- 请求 id、响应时间、JSON charset、CORS、logger、60s timeout。
- 所有 API 响应统一携带 `X-Robots-Tag: noindex`，包括 JSON、XML、重定向、304 和错误响应。
- `/` 和 `/health` 状态接口，以及禁止搜索引擎抓取整个 API hostname 的 `/robots.txt`。
- `users`、`subjects`、`resources`、`collections`、`feed`、`sitemaps` 路由。
- 查询错误到 JSON / XML 的统一转换。

CORS 允许任意来源（`Access-Control-Allow-Origin: *`），并通过
`Access-Control-Expose-Headers` 显式暴露 `X-Request-Timestamp`、`X-Response-Timestamp`、`X-Request-Id` 和
`ETag`，使浏览器跨域调用能够读取数据时间戳、请求追踪 ID 和缓存校验值。
该配置也适用于错误和 304 响应；仅允许来源并不会让浏览器 JavaScript 读取这些响应头。
请求追踪优先使用调用方的 `X-Request-Id`，其次兼容共享 SDK 的 `X-Trace-Id`，
都未提供时生成 UUID；响应统一返回 `X-Request-Id`。

`/sitemaps/*` 是供 Web 生成站点地图使用的内部契约，不列入公开 `/openapi.json` 或 Swagger 页面。源定义保留在 `apps/web/src/pages/docs.api/spec.json`，由 `getPublicOpenApiSpec()` 过滤后对外发布。

- `GET /sitemaps/subjects` 返回未隐藏条目的 `id`、`activedAt`、`isArchived`，包含已归档条目。与 Web 共用[条目页可见性](./subject-data-source.md#条目页可见性)设置。
- `GET /sitemaps/{year}/{month}` 按上海时区的资源发布时间查询月份，排除已删除和重复资源，返回 `count` 及资源的 `id`、`provider`、`providerId`、`fetchedAt`。支持 2020 年至当前年月；数字参数越界或查询失败时返回 HTTP 200、`status: ERROR` 和空 `resources`，不含 `count`。非数字路径不匹配路由。

`makeServer()` 额外注册 `/mcp`，并将 `/.well-known/mcp/server-card.json` 重定向到 Web 站点；注册资源管理路由时，普通 server 使用 `src/server/routes/admin/cron-client.ts` 通过 `CRON_URL` 转发请求，`makeExecutor()` 为 cron 挂载内网路由并使用本地任务实现，并由 `Executor.start()` 注册每 5 分钟 fetch、每小时 sync 的 cron job。

`/mcp` 使用无状态 Streamable HTTP：每个请求创建独立的 server/transport，POST 保留 SSE 响应，在流结束、取消或出错后关闭 transport 并记录完成日志；通知和 HTTP 错误在响应生成后清理。不签发 session id；GET 独立 SSE、DELETE 等非 POST 请求返回 405（`Allow: POST`），OPTIONS 仍由全局 CORS 处理。

传输层 `HTTPException` 保留状态码、响应体和响应头，未知异常返回脱敏 500。完成日志记录 HTTP 方法、状态码、异常状态码、request id、UA 和耗时。HTTP 失败应按状态码统计；HTTP 200 中的 MCP `isError` / JSON-RPC 错误属于另一类失败，不能计为 HTTP 500。

## 管理接口

Server 和 Feed 使用 `/admin` 前缀，Cron 使用 `/internal/cron` 前缀。两端共用下表中的 HTTP 方法和路径后缀，均校验 Bearer 凭据。单条对象用单数，集合用复数，任务写明动作。旧路径已移除。

| 方法 | 路径后缀 | 用途 |
| --- | --- | --- |
| POST | `/providers/refresh` | 从数据库刷新当前进程的来源状态并返回全部来源 |
| POST | `/provider/:provider/fetch` | 抓取最新资源 |
| POST | `/provider/:provider/sync` | 同步指定页，查询参数 `start` 和 `end` 默认分别为 1 和 10 |
| GET | `/resource/:provider/:id` | 按来源和来源 ID 读取单条资源管理状态 |
| PATCH | `/resource/:provider/:id` | [修改资源绑定、详情页可见性或强刷正文](./resources-write-flow.md#web-详情页管理) |
| GET | `/subject/:id` | 按 Bangumi ID 读取条目管理状态 |
| PATCH | `/subject/:id` | [隐藏或恢复条目页](./subject-data-source.md#条目页可见性) |

除 `/providers/refresh` 在收到请求的进程执行外，Server 和 Feed 将其余操作转交 Cron。例如 `PATCH /admin/subject/123` 转发到 `PATCH /internal/cron/subject/123`。抓取和同步返回 HTTP 202，响应中的 `mode` 为 `queued` 或 `already_running`。管理接口不列入公开 OpenAPI。

## 代码逻辑分类

| 目录 | 主要职责 |
| --- | --- |
| `src/connect/` | Postgres、Redis、迁移连接 |
| `src/schema/` | Drizzle 表、关系和类型导出 |
| `src/server/routes/` | HTTP 路由定义 |
| `src/resources/` | 资源查询、写入、去重、详情回填、任务执行 |
| `src/providers/` | provider 状态和 scraper 适配 |
| `src/subjects/` | Bangumi subject 导入、索引和 calendar 维护 |
| `src/push/` | Telegram 消息状态机、过滤、消息构造和发送队列 |
| `src/users/` | 发布者和字幕组缓存 / 查询 |
| `src/collections/` | 收藏夹生成和读取 |
| `src/feed/` | RSS 筛选条件规范化、资源映射、序列化与内容缓存；HTTP 条件响应由 feed 路由处理 |
| `src/server/sitemap/` | sitemap 输出 |
| `src/server/mcp/` | MCP 服务封装 |
| `src/utils/` | 缓存、数据库重试、jieba、时间等工具 |

## 资源主链路

资源主写链路在 `src/resources/jobs.ts`：

1. `runFetchJob()` 抓最新资源，执行 `upsertResources()`，维护重复链，发布通知，并异步触发 Telegram 推送。
2. `runSyncJob()` 抓指定页区间，执行 upsert、删标、重复链维护和通知。
3. `ResourcesModule` 负责确保发布者 / 字幕组存在、转换资源、插入或更新 DB、维护 duplicated 关系。
4. `QueryManager` 负责资源列表查询、按 cursor 和完整筛选条件缓存精确批次、Redis 缓存、通知后的缓存刷新。
5. `DetailsManager` 负责 detail cache、详情回源和必要的资源回填修正。

更细的 resources 写入、查询和索引背景见本目录其他文档。

## 修改入口建议

- 改 API 响应或路由：先看 `src/server/routes/`，再看对应模块。
- 改资源列表筛选：先看 `src/resources/query.ts`、`docs/server/resources-query.md` 和 `docs/client/pagination.md`。
- 改抓取 / 同步：先看 `src/resources/jobs.ts`、`src/providers/` 和 `docs/server/resources-write-flow.md`。
- 改 Telegram：先看 `src/push/` 和 `docs/server/telegram-push-flow.md`。
- 改表结构：先看 `src/schema/`、`drizzle/`，并补充迁移影响说明。
