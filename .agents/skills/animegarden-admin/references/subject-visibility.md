# 管理番剧条目页

用 Bangumi 条目 ID 定位番剧。例如 `https://animes.garden/subject/123` 和 `https://bgm.tv/subject/123` 都取 `123`。若只有作品名，先核对季度和条目 ID。目标不明确时请用户确认。

隐藏仅影响该条目的 HTML、Markdown 和 `/sitemap-subjects.xml`。资源详情页、搜索、周历、资源绑定、RSS 和 Telegram 保持原样。不要批量修改关联资源。

## 命令

在已安装依赖并构建 `@animegarden/client` 的仓库根目录用 Node 24+ 执行。脚本自动读取当前目录的 `.env`，已有环境变量优先。密钥按 `--secret`、`ADMIN_SECRET`、`SECRET` 的顺序读取，优先通过环境变量提供，避免在命令和回复中显示密钥。

```sh
script=.agents/skills/animegarden-admin/scripts/subject-visibility.mjs
node "$script" status 123
```

默认连接线上 API（`https://api.animes.garden/`）。操作其他环境时，所有命令都要带上同一个 `--url`，例如 `node "$script" status 123 --url http://127.0.0.1:8080/`。

| 用户意图 | 命令 | 请求 |
| --- | --- | --- |
| 查询状态 | `node "$script" status 123` | GET |
| 隐藏条目页 | `node "$script" hide 123` | PATCH `{"isHidden":true}` |
| 恢复条目页 | `node "$script" restore 123` | PATCH `{"isHidden":false}` |

## 判读结果

脚本请求 `/admin/subject/:id`，成功时输出 JSON。向用户报告条目 ID、名称和保存的状态。`subject.isHidden` 为 `true` 表示已隐藏，`false` 表示允许展示。写操作额外返回 `changed`，为 `false` 表示原本就处于目标状态。

隐藏后页面返回 404，条目链接从 sitemap 移除。恢复后仍需 bgmx 有对应资料。页面缓存可保留约 1 分钟，Server 漏收通知时每 10 分钟轮询刷新。详见[条目页可见性](../../../../docs/server/subject-data-source.md#条目页可见性)。

管理接口返回 404 表示本地库没有该条目，不能据此判定页面已隐藏。401 或 403 时核对环境和密钥，503 时检查 Server 到 Cron 的连接。写请求超时或回执异常时，先在同一环境执行 `status` 核对保存的状态。
