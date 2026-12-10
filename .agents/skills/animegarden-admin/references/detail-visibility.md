# 管理 Web 详情页

每次操作由 `provider` 和规范的 `providerId` 定位一条记录。来源支持 `dmhy`、`mikan`、`moe`、`ani`。例如 `/detail/dmhy/123` 和旧链接 `/detail/dmhy/123_title.html` 都使用 `dmhy 123`。其他来源使用资源记录中的原始 ID。若只有标题、磁力或 Subject，先取得确切的来源和 ID。

按用户指定的环境和动作执行。询问当前状态用 `status`；明确要求关闭或恢复该条记录时才使用对应写命令。切换仅影响该条记录的 Web 详情页、站内详情入口和月度 sitemap。资源仍可列出、播放和下载，公开详情 JSON、RSS、Telegram、MCP 和 DSH 继续工作。

## 命令

在已安装工作区依赖、已构建 `@animegarden/client` 的仓库根目录用 Node 24+ 执行。脚本与 manager CLI 共用环境加载和管理鉴权：自动读取当前目录的 `.env`，已有进程环境变量优先。鉴权依次使用 `--secret`、`ADMIN_SECRET`、`SECRET`。

```sh
script=.agents/skills/animegarden-admin/scripts/detail-visibility.mjs
node "$script" status dmhy 123
```

默认连接项目配置的线上 API（`https://api.animes.garden/`）。本地联调时显式覆盖地址，例如 `node "$script" status dmhy 123 --url http://127.0.0.1:8080/`。

| 目标 | 命令（默认线上） | 成功响应中的 `resource.isDetailHidden` |
| --- | --- | --- |
| 关闭详情页 | `node "$script" hide dmhy 123` | `true` |
| 恢复同一 URL | `node "$script" restore dmhy 123` | `false` |

`status` 发送 GET，写操作向同一路径 `/admin/resources/:provider/:providerId` 发送 PATCH，正文仅含布尔字段 `isDetailHidden`。重复设置相同值幂等。脚本校验响应中的资源标识和状态，成功时输出 JSON，例如：

```json
{"status":"OK","resource":{"id":1,"provider":"dmhy","providerId":"123","title":"示例","subjectId":null,"isDetailHidden":true}}
```

## 判读结果

管理响应表示已保存的状态。关闭和恢复随详情页、客户端查询、列表、CDN 和月度分片各自的缓存刷新生效；缓存期内，页面可以继续显示原结果，分片可以返回 304。`admin patch --force` 用于重新抓取正文，会保留隐藏设置。详见[缓存和发布说明](../../../../docs/server/resources-write-flow.md#隐藏和恢复何时生效)。

脚本失败时以非零状态退出。400 检查参数，401/403 检查目标环境和密钥，404 核对来源与规范 ID。503 检查 Server 到 Cron 的连接与鉴权。写请求超时、连接中断或回执异常时，在同一环境用 `status` 核对已保存的值，再决定是否重试。
