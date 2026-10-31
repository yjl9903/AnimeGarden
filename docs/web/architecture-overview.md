# Web 架构总览

`apps/web` 是 TanStack Start 前端应用，使用 Hono Node server 托管。
Web 负责 SSR、hydration、资源浏览、搜索、收藏夹、详情、站点地图、OpenAPI 展示和交互埋点；
资源 API 与 RSS 由独立 server/feed 服务提供。

## 运行入口

| 入口 | 位置 | 职责 |
| --- | --- | --- |
| Node server | `server.mjs` | 静态资源、health、转发页面请求到 Start |
| Router | `src/router.tsx`、`src/routes/` | 文件路由、loader、head 与导航 |
| 全局中间件 | `src/start.ts` | Markdown 协商、非 HTML 响应 ETag |
| 页面组件 | `src/pages/` | 渲染页面和局部交互 |
| Vite | `vite.config.ts` | Start、React、UnoCSS、Icons、Info、Analytics 和 Inline |

部署使用 Node/Fly。Vite 通过 `resolve.tsconfigPaths: true` 解析 TypeScript 路径，
配置目录以 `import.meta.dirname` 定位。

Header 的站内导航统一使用 TanStack Router `Link`，包括周历数据未就绪时的 `/anime` 兜底入口，避免整页刷新。RSS 指向独立 feed 服务，保留原生 `<a target="_blank">`，不交给页面路由处理。

资源列表和详情页唤起下载器时，磁力链接按浏览器编码后的长度限制在 2,046 字节以内，以兼容 Windows 版 Chrome。超长链接保留资源哈希，并按原顺序保留能容纳的完整参数。「复制所有磁力链接」仍包含全部 tracker。[问题 #2881](https://github.com/yjl9903/AnimeGarden/issues/2881)

## 请求链路

1. Hono 处理静态资源和 `/health`，`/api/*` 返回 404。
2. 其他请求进入 TanStack Start。
3. 页面 loader 使用 Query options 获取数据。
4. Query 通过 `createServerFn()` 调用 `@animegarden/client` 或服务端 Bangumi 数据源。
5. Route 组装 props，Page 渲染视图；交互页面继续订阅相同 Query。

SSR、客户端导航和预加载都可以执行 loader。
Node-only 依赖、私密环境变量和后端访问封装在 server function 中。
API 与 feed 地址通过 `WEB_SERVER_URL`、`FEED_HOST` 和 client 配置确定。

## 状态与缓存

| 状态 | 归属 |
| --- | --- |
| URL、params、search、页面结构 | TanStack Router |
| 资源、版本、详情、Subject、周历和收藏夹响应 | TanStack Query |
| 主题、本地收藏、搜索历史、字幕组偏好与侧栏状态 | TanStack Store |

Router 为每个实例创建 QueryClient 和 UI stores，SSR 按请求隔离。
普通命令式查询使用 `queryClient.query()`，无限列表使用 `queryClient.infiniteQuery()`。
fresh 缓存复用，stale 或 invalidated 时查询新结果；聚合查询的子项遵循相同规则。

资源、版本、收藏夹的 staleTime 为 1 分钟，详情、Subject、周历为 1 小时。
HTTP 缓存与 Query 新鲜度分别配置，详见[性能与缓存](./performance.md)。

## 资源页面

资源列表路由通过 `loaderDeps` 将筛选条件纳入 loader 缓存标识。Header 悬停预加载和切换分类、字幕组时，即使路径相同，也不能复用另一组筛选条件的数据；RSS 链接使用当前筛选。

GET server function 和 SSR loader 的公开缓存头统一由 `src/utils/response.ts` 设置：timestamp、资源列表和 collection 页面使用 `public, max-age=30, s-maxage=60`，成功的详情响应（HTML、Markdown 和 server function）使用 `public, max-age=3600, s-maxage=86400`，客户端详情查询缓存 1 小时。关闭或恢复后，详情可见性随各层缓存正常刷新。Web 的 API 封装在列表、收藏夹和详情请求上附加 `internal=true`，从同一响应读取 `isDetailHidden`。HTML 和 Markdown 读取到隐藏状态时均返回通用 404。默认 API 响应省略此字段，公开 SDK 的请求选项和资源类型沿用原有定义。上游失败或 `ok: false` 时返回错误状态并设置 `Cache-Control: no-store`，避免浏览器或 CDN 缓存错误响应。

资源页通过 `useResourceList()` 使用原生无限查询。
共享 `pages: 1` 配置使刷新替换为新首批，续页沿 nextCursor 追加。
首次失败仍保持查询订阅，后续刷新可以恢复页面。

全局已知版本保存在 timestamp Query，前台每 60 秒旁路刷新。
资源请求开始时同步读取已知版本，编码为无位置 cursor；未知时由服务端选择版本。
版本及列表刷新规则见[资源查询与分页](./resources-pagination.md)。

| 页面 | 展示方式 |
| --- | --- |
| 首页 | 单批资源预览 |
| `/resources` | 筛选结果与无限滚动 |
| `/subject/:subject` | 单批最多 1000 条，按字幕组或发布者分组 |
| `/collection/:hash` | 每个筛选项最多 100 条，按分组展示 |
| `/iframe` | loader 按 URL limit 查询后静态展示 |

首页、Subject 和收藏夹仅在有更多结果时显示右对齐的“→ 全部资源”。
Subject 的分组标题携带相应筛选条件进入资源列表。
iframe 保留 className/style，limit 变化时重新加载，并停用全局版本轮询。

站内资源链接使用 `Link` 和 `getResourcesRouteLink()`，链接与 canonical 只携带筛选条件。
旧 `/resources/:page` 的有效页码在 HTML、Markdown 下均以 308 跳转到 `/resources`，非法页码返回 404。
旧 `/subject/:subject/:page` 带有效资源筛选时以 308 跳转到带条目 ID 和筛选条件的 `/resources`，否则跳转到 Subject 主页。

页面宽度和外侧留白由 Layout 管理。收藏夹等无外框资源分组直接使用内容宽度，
标题沿用首页的响应式左缩进，分组间距沿用 Subject 页。

## Bangumi 与周历

Bangumi 数据由服务端按需查询 bgmx，页面经 `src/query/subject.ts` 读取，
资料转换和缓存规则见[Subject 数据源](../server/subject-data-source.md)。

周历数据包括七天 calendar 和独立 web 数组。内部将 WEB 作为第八组，
页面轮转前七组后固定展示 WEB；星期目录与 Markdown 使用相同分类。
桌面星期目录在视口宽度达到 1024px 时显示。

Calendar 的 season 为季度月份 `YYYY-MM`，is_active 用于默认季度选择。
`getCalendars()` 返回的所有季度都进入季度菜单、直达页面、站点地图和 Markdown。
不存在的季度返回 404；数据源失败按上游错误处理。

## 内容输出与发现

| 内容 | 入口与规则 |
| --- | --- |
| HTML | TanStack Start SSR 与 hydration |
| Markdown | 支持的页面在 GET/HEAD 且 Accept 为 text/markdown 时，由 `src/markdown/` 输出 |
| Sitemap | `src/sitemap/` 与 sitemap server routes，调用后端内部 sitemap API |
| OpenAPI | `/openapi.json` 与 `/docs/api` |
| Agent 发现 | `/llms.txt`、`/.well-known/*` |
| Skill 文件 | 构建时复制到 `/.well-known/agent-skills/animegarden/`，生成内容摘要 index.json |

非 HTML 的 router GET 200 响应生成强 ETag，处理 If-None-Match；
Sitemap HEAD 与 GET 共用内容来源。HTML streaming 和 server function 使用各自协议。
Skill Markdown 文件由 Node server 直接以 `text/markdown; charset=utf-8` 返回。

## Skills 与引导

`/skills` 是 Agent Skills onboarding 页面，复用全站 Layout、搜索、收藏夹侧栏与主题。正文为静态内容，不依赖资源 API 成功返回；全局导航和页脚仍使用现有查询。使用方式分为「直接使用」「安装 Skill」「安装 MCP」和「安装插件」四个同级章节：Skill 可通过 skills CLI 本地安装，也可将包含本站 `/.well-known/agent-skills/animegarden/SKILL.md` 地址的提示词交给支持网页读取的 Agent 直接使用；插件提供 Codex、Claude Code 的安装命令和 DeepSeek Harness 的安装提示词（由 Harness 代理调用 `plugin_manager` 安装），与仓库 README 同步维护。Skill 的「直接使用」与「安装 Skill」以两个独立代码块同时展示，直接使用和首屏复制共享带 Skill Markdown 链接的提示词；MCP 和插件客户端保留独立的紧凑标签切换。MCP 章节提供 Codex 和 Claude Code 的 HTTP 服务添加命令，端点为 `https://api.animes.garden/mcp`，Claude Code 使用用户级配置；HTML 和 Markdown 响应共用命令定义。代码块共享渲染和复制按钮。紧挨「直接使用」标题及各示例复制按钮旁的 `OpenInChat` 下拉提供 ChatGPT、Codex、Claude、Cursor、DeepSeek，将完整 Skill prompt 通过 URLSearchParams 编码传入。ChatGPT 使用 `surface=work` 打开 Work 模式，Codex 使用 `codex://new?prompt=…` 唤起桌面端并预填新会话；Claude 和 Cursor 保留网页入口。保留复制兜底。DeepSeek 使用 `https://chat.deepseek.com/?q=…` 预填可编辑的提示词，不传 `autosend`，由用户确认后发送（2026-11-04 已在登录状态的官网验证中文、换行、Markdown 链接和特殊字符）。豆包、千问、Kimi、智谱清言、MiniMax（国内站）使用「复制并打开」入口：先复制完整 Skill prompt，再导航到应用；复制失败时不导航并提示手动复制，弹窗被阻止时在当前标签页打开。千问直达 `https://www.qianwen.com/chat/workbench`，默认进入「工作」模式。平台 Skill 地址覆盖集中维护在 `src/components/Skills/chat-apps.ts` 的 `chatAppSkillURLs`：元宝因输出结果不稳定暂时从菜单隐藏，保留平台与 Skill 地址配置以便恢复。DeepSeek 和元宝的配置使用 GitHub 文件页面 `https://github.com/yjl9903/AnimeGarden/blob/main/skills/animegarden/SKILL.md`，智谱清言使用 GitHub raw 地址 `https://raw.githubusercontent.com/yjl9903/AnimeGarden/main/skills/animegarden/SKILL.md`，其余平台使用本站部署地址。生成应用入口时先替换提示词中的 AnimeGarden Skill 链接，再用于 URL 预填或剪贴板复制；普通复制按钮仍使用本站地址。应用菜单高度受当前视口可用空间约束，超出时可滚动。Markdown 响应保留提示词和安装命令，不展示聊天应用打开链接。页脚将原 Agent Skills 与 MCP 入口合并为「Skills / MCP」，指向此页。页面支持复制命令和提示词，不展示常见问题；首屏使用无外框的 Codex 风格静态对话展示示例提示词、始终展开的静态搜索记录与结果表格，不展示应用标题栏或输入框。对话的中性色、字号和间距参照维护者提供的 Codex 截图；示例统一使用上伊那牡丹；prompt 引用和搜索记录复用网站 favicon。表格为站内查询并核对详情所得的第一话固定样例，表格按字幕组、规格、大小和播放 / 下载分列；字幕组名称链接到固定样例的详情页，规格从真实标题及文件列表提取，播放复用 `getKeepShareURL` 跳转 KeepShare，下载使用磁力链接，不在页面加载时实时搜索。复制后的提示词由用户在 Agent 中执行。

`OpenInChat` 提供应用打开与“复制并打开”两类入口，
平台地址和 Skill URL 覆盖由 `src/components/Skills/chat-apps.ts` 管理。
链接参数使用 URLSearchParams 编码，复制成功后才执行复制型跳转。

首页保留 Skills/MCP 入口。`SkillsOnboarding` 使用 localStorage 限制累计展示两次、
sessionStorage 限制同一标签页会话展示一次；首次进入 Skills 页时跳过引导，
点击发送入口后停止提示。提示词组件与 Skills 页共用。
发布与插件维护见[集成文档](../integrations/README.md)。

## 代码导航

| 目录 | 职责 |
| --- | --- |
| `src/routes/` | loader、head、URL 归一化、redirect 和页面数据订阅 |
| `src/pages/` | 页面渲染和局部组件，以 props 接收数据 |
| `src/layouts/` | Layout、Header、Footer、Search、Sidebar、Theme、Loading |
| `src/components/` | 通用 UI、资源表格、滚动哨兵、Skills 组件 |
| `src/query/` | Query options、mutation 和 server functions |
| `src/stores/` | 本地 UI 状态 |
| `src/markdown/`、`src/sitemap/` | Markdown 与站点地图 |
| `src/utils/` | URL、canonical、日期、错误、埋点和代码生成 |
| `public/` | favicon、PWA 和公开静态资源 |

页面图标统一在 `src/routes/__root.tsx` 声明，资源位于 public。
交互事件见[Umami 契约](./umami-tracking.md)，搜索引擎规则见[SEO 方案](./google-search-seo-plan.md)。
