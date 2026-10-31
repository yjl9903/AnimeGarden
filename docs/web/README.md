# @animegarden/web 文档索引

本目录记录 `apps/web` 的路由、数据状态、页面交互、缓存和输出契约。

## 架构总览

| 文档 | 内容 | 适用场景 |
| --- | --- | --- |
| [architecture-overview.md](./architecture-overview.md) | Web 应用运行形态、TanStack Start 路由、数据加载、feed/sitemap、状态和样式目录导览 | 新介入前端代码、调整页面结构或评估影响范围时先读 |
| [../server/deployment-topology.md](../server/deployment-topology.md) | 线上域名、Fly app、内网后端与 public API 服务关系 | 排查线上可用性或调整跨服务调用时先读 |

## 资源查询与页面行为

| 文档 | 内容 |
| --- | --- |
| [分页契约](../client/pagination.md) | API 字段、内部 cursor 与 SDK 聚合 |
| [资源查询与分页](./resources-pagination.md) | Query key、版本旁路、首批刷新、续页和页面规则 |
| [性能与缓存](./performance.md) | Query 新鲜度、HTTP 缓存、页面数据范围与评估指标 |

## 输出与事件

| 文档 | 内容 | 适用场景 |
| --- | --- | --- |
| [umami-tracking.md](./umami-tracking.md) | Umami 事件、字段、触发时机和接入位置 | 修改前端交互或埋点时先读 |
| [google-search-seo-plan.md](./google-search-seo-plan.md) | 页面文案、索引白名单、canonical、robots 与 Sitemap | 修改 SEO 输出或搜索展示时先读 |

## 维护约定

- 前端布局与文案遵循 [前端开发规范](../../apps/web/AGENTS.md)：避免不必要的次级标签和说明，让布局本身表达关系与操作。
- 搜索框的人类可读语法（普通词、`+词`/`-词` 与 `字幕组:`、`类型:` 等前缀操作符）由 [`apps/web/src/layouts/Search/parse.ts`](../../apps/web/src/layouts/Search/parse.ts) 的 `parseSearchInput` 解析（`Search/utils.ts` 继续 re-export）；网站搜索页与 DeepSeek Harness 插件面板都以相对路径复用该模块，修改语法时需同时验证这两处。
- 普通词默认走全文搜索（`search`），加包含词或排除词仍保持全文搜索。只有显式使用 `标题:`、`匹配:` 或 `title:` 时，普通词才与指定标题一起按任一命中（`include`）匹配。例如 `A B +1080p` 全文搜索 A 和 B，`标题:A B +1080p` 匹配标题含 A 或 B 的资源，两者都要求标题包含 1080p。Web 搜索框回填时保留包含词和排除词。
- 同模块的 `setSearchFilters(text, filters)` 通过对象设置动画、字幕组和类型筛选：未提供的字段保持不变，提供的字段整体覆盖，空数组清除。它覆盖所有语法别名并保留其他 token 的原始引号和转义；插件的工具栏筛选复用此方法。

- 新增埋点时记录事件名、触发场景、属性和接入位置。
- 同类行为优先复用统一事件名和属性结构。
- 调整用户流程、运行时适配或入口时，同步检查是否需要更新架构和埋点说明。
