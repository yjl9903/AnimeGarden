# 线上部署拓扑

检查日期：2026-06-12

## 域名与服务

生产环境全部部署在 Fly.io。当前域名、Fly app 和代码目录关系如下：

| 入口                                            | Fly app                         | 代码目录      | 暴露范围 | 说明                                                         |
| ----------------------------------------------- | ------------------------------- | ------------- | -------- | ------------------------------------------------------------ |
| `https://animes.garden`                         | `animegarden-web-production`    | `apps/web`    | 公网     | 网站页面入口，运行 Web app                                   |
| `http://animegarden-server-production.flycast/` | `animegarden-server-production` | `apps/server` | Fly 内网 | Web app 通过内网 HTTP 调用的后端服务，不直接对公网暴露 |
| `https://api.animes.garden`                     | `animegarden-feed-production`   | `apps/server` | 公网     | 独立 public API 服务                                         |

## Web 配置关系

`apps/web/fly.toml` 的线上构建参数表达了页面服务端和浏览器公开入口：

- `WEB_SERVER_URL` 指向 `animegarden-server-production.flycast`，供 Web app 服务端渲染和 loader 访问内网后端。
- `FEED_HOST` 指向 `api.animes.garden`，用于浏览器侧和页面展示的公开 API / feed 地址。

Web 的 `APP_HOST`、`FEED_HOST`、`WEB_SERVER_URL`、`KEEPSHARE_ID`、`UMAMI_HOST` 和 `UMAMI_ID` 由 Vite 在构建时读取。修改这些值后需要重新构建 Web 镜像。
Web 部署工作流还通过 `--build-arg` 传入 `VITE_WEB_RELEASE_DATE`（执行 `flyctl deploy` 时的 UTC+8 日期，格式为 `YYYYMMDD`）和 `VITE_WEB_COMMIT_SHA`（`GITHUB_SHA`），用于[在 Umami 中按版本筛选](../web/umami-tracking.md#按版本筛选)。

Server 和 Feed 的 `APP_HOST`、`TELEGRAM_CHAT_ID`、`KEEPSHARE_ID` 和 `CRON_URL` 由 Fly 的 `[env]` 在进程启动时注入。两者可复用同一后端镜像。

## Server 调用 cron

内网 server 和 public API 的资源管理请求都通过 `CRON_URL` 直连 cron。两个 Fly app 的配置均指向
`http://cron.process.animegarden-server-production.internal:3000`。cron 监听 `fly-local-6pn`
私网 IPv6 地址，只有 server 进程组接入 Fly HTTP 入口。

抓取、同步、单条资源和条目管理通过带 Bearer 鉴权的 `/internal/cron/*` 执行，详见[管理接口](./architecture-overview.md#管理接口)。两个 app 需要配置
相同的 `ADMIN_SECRET`（兼容 `SECRET`）。server 直接转发 cron 的业务响应。
内网连接失败、服务间鉴权失败或 cron 返回 5xx 时，server 返回 503。写请求不自动重试。
定时任务在 cron 本机执行。资源变更仍通过 Redis 的 `notify-resources` 广播给各读取进程。

本地可用 `cron --host 127.0.0.1 --port 3001` 启动执行器，再用
`start --port 8080 --cron-url http://127.0.0.1:3001` 启动 server，两者使用相同的管理密钥。
管理接口更名不保留旧路径。先部署 cron，再部署 server 和 feed，最后切换管理脚本。新旧版本混跑期间，手动管理请求可能返回 404。

## 前端发布后的 CDN 缓存清理

`.github/workflows/deploy-fly.yml` 的 production Web job
使用 `.node-version` 和 `package.json` 中的 pnpm 版本安装冻结锁文件的依赖，
在 `flyctl deploy` 成功后通过项目内的 `pnpm exec cf cache purge` 清理
`animes.garden` 页面路径的 CDN 缓存。`cf` 版本由根 `package.json` 和
`pnpm-lock.yaml` 统一管理。

- 首页 `https://animes.garden/` 按完整 URL 清理，不使用根路径前缀。
- `/resources`、`/subject`、`/detail`、`/calendar`、`/collection`、`/anime`、
  `/about`、`/iframe`、`/docs/api` 按路径前缀清理，包括这些路径的查询参数变体。
- `/assets/` 下的 JS/CSS、图片等静态资源保留缓存。新增页面路径时同步更新工作流中的前缀列表。

GitHub 仓库的 Settings → Secrets and variables → Actions 需要配置：

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Secret | `CLOUDFLARE_API_TOKEN` | 具有目标 Zone 的 `Cache Purge` 权限的 API Token |
| Variable | `CLOUDFLARE_ZONE_ID` | `animes.garden` 所属 Zone 的 ID |

清理失败时 job 报错，但不会自动回滚已完成的 Fly 部署。
test 环境和 server/feed job 不执行清理。Web job 不取消正在执行的发布，确保后续发布
不会中断当前发布的缓存清理步骤。

清理范围不包含 `api.animes.garden` 等其他 hostname，也无法移除用户浏览器已经保存的缓存。
404 等错误响应仍需正确配置 `no-store`，静态资源在版本切换期间仍需保持可用。

## 排查边界

服务监控地址：[status.animes.garden](https://status.animes.garden/)，网站页脚的「监控」入口指向此地址。

排查线上可用性时，需要分别观察：

- `animegarden-web-production`：页面请求、SSR、静态资源、Web 健康检查。
- `animegarden-server-production`：Web 内网后端、资源查询、详情查询、cron 内网 HTTP 调用；health check timeout 为 30 秒，避免慢查询高峰时 10 秒探活误判。
- `animegarden-feed-production`：`api.animes.garden` public API 和 feed 链路。

常用 Fly CLI 只读命令：

```bash
fly status --app animegarden-web-production
fly status --app animegarden-server-production
fly status --app animegarden-feed-production
fly checks list --app animegarden-web-production
fly logs --app animegarden-web-production --no-tail
fly logs --app animegarden-server-production --no-tail
fly logs --app animegarden-feed-production --no-tail
```
