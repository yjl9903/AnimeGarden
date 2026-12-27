# @animegarden/web 文档索引

本目录承载 `apps/web` 相关的关键架构设计、实现记录、前端交互约定、运行时适配和历史决策日志。后续修改页面路由、数据加载、代理、样式体系、埋点或部署适配时，应优先在这里补充对应文档。

## 架构总览

| 文档 | 内容 | 适用场景 |
| --- | --- | --- |
| [architecture-overview.md](./architecture-overview.md) | Web 应用运行形态、TanStack Start 路由、数据加载、feed/sitemap、状态和样式目录导览 | 新介入前端代码、调整页面结构或评估影响范围时先读 |
| [../server/deployment-topology.md](../server/deployment-topology.md) | 线上域名、Fly app、内网后端与 public API 服务关系 | 排查线上可用性或调整跨服务调用时先读 |

## 文档列表

| 文档 | 内容 | 适用场景 |
| --- | --- | --- |
| [resources-pagination.md](./resources-pagination.md) | Web 无限滚动、时间游标和缓存 | 调整列表续查、预览、旧链接或迁移原生游标时先读 |
| [umami-tracking.md](./umami-tracking.md) | Umami 已接入事件、事件属性、接入位置和未覆盖点击埋点 TODO | 修改前端导航、资源列表、搜索、收藏夹、详情页或埋点时先读 |
| [google-search-seo-plan.md](./google-search-seo-plan.md) | Google Search 当前实现进度、方案概述、逐页面 SEO 配置、robots.txt 和 Sitemap 范围 | 修改 title/description、canonical、robots、JSON-LD、Sitemap 或搜索展示时先读 |
| [tanstack-start-parity-test-paths.md](./tanstack-start-parity-test-paths.md) | TanStack Start 迁移期间本地与线上对齐验证路径、已发现差异和自动化断言建议 | 做迁移回归、补 e2e 测试或核对页面行为时先读 |

## 维护约定

- 前端布局与文案遵循 [前端开发规范](../../apps/web/AGENTS.md)：避免不必要的次级标签和说明，让布局本身表达关系与操作。
- 搜索框的人类可读语法（普通词、`+词`/`-词` 与 `字幕组:`、`类型:` 等前缀操作符）由 [`apps/web/src/layouts/Search/parse.ts`](../../apps/web/src/layouts/Search/parse.ts) 的 `parseSearchInput` 解析（`Search/utils.ts` 继续 re-export）；网站搜索页与 DeepSeek Harness 插件面板都以相对路径复用该模块，修改语法时需同时验证这两处。
- 普通词默认走全文搜索（`search`），加包含词或排除词仍保持全文搜索。只有显式使用 `标题:`、`匹配:` 或 `title:` 时，普通词才与指定标题一起按任一命中（`include`）匹配。例如 `A B +1080p` 全文搜索 A 和 B，`标题:A B +1080p` 匹配标题含 A 或 B 的资源，两者都要求标题包含 1080p。Web 搜索框回填时保留包含词和排除词。
- 同模块的 `setSearchFilters(text, filters)` 通过对象设置动画、字幕组和类型筛选：未提供的字段保持不变，提供的字段整体覆盖，空数组清除。它覆盖所有语法别名并保留其他 token 的原始引号和转义；插件的工具栏筛选复用此方法。

- 新增埋点时记录事件名、触发场景、属性和接入位置。
- 同类行为优先复用统一事件名和属性结构。
- 调整用户流程、运行时适配或入口时，同步检查是否需要更新架构和埋点说明。
