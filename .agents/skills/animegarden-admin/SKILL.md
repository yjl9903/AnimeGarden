---
name: animegarden-admin
description: AnimeGarden 管理员运维工具。用于查询、隐藏（关闭、下架）或恢复番剧条目页（Subject，isHidden）和单条资源详情页（isDetailHidden）的 Web 可见性。
---

# AnimeGarden 管理员

按用户指定的环境、对象和动作选择脚本。询问状态时用 `status`，仅在用户明确要求隐藏或恢复时使用 `hide` 或 `restore`。两个脚本默认连接线上 API。

| 管理对象 | 脚本 | 操作文档 |
| --- | --- | --- |
| 番剧条目页 `/subject/:id` | [subject-visibility.mjs](scripts/subject-visibility.mjs) | [Bangumi ID、命令和生效时间](references/subject-visibility.md) |
| 资源详情页 `/detail/:provider/:providerId` | [detail-visibility.mjs](scripts/detail-visibility.mjs) | [资源定位、命令和生效时间](references/detail-visibility.md) |
