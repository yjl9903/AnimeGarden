# Resources 插入与更新链路梳理

日期：2026-04-09

## 背景

`apps/server` 当前在线上实际承载了三类服务角色：

1. `fly.server.toml` 中的 `server` 进程
2. `fly.server.toml` 中的 `cron` 进程
3. `fly.feed.toml` 中的 `server` 进程

从代码实现看，这三类进程都基于同一套 `apps/server` 代码启动，也都能连接同一个 Postgres 和 Redis；但它们在部署职责上并不相同。

本文聚焦说明：

1. 哪个服务负责主资源写入
2. `resources` 的插入、更新、删标、详情回填分别经过哪些代码路径
3. 三类服务之间如何通过数据库和 Redis 传递数据
4. 哪些路径属于预期主链路，哪些只是代码层面的例外写路径

## 服务角色

### 1. Web 服务

对应 `fly.server.toml` 里的 `server = './apps/server/manager.sh start'`。

职责上，它主要服务 web 前端调用，包括：

- `/resources`
- `/resource/:provider/:id`
- `/detail/:provider/:id`
- `/subjects`
- `/collections`
- `/feed.xml`

启动入口是 `cli start`，会以 `profile: 'server'` 创建普通服务实例。

### 2. Cron 服务

对应 `fly.server.toml` 里的 `cron` 进程组。

职责上，它是资源抓取、插入、更新、删标的主执行者。

启动入口是 `cli cron`，会以 `profile: 'cron'` 创建执行器，并注册定时任务：

- 每 5 分钟按 provider 调用一次 `queueFetch()`
- 每小时按 provider 调用一次 `queueSync()`

### 3. Feed / OpenAPI 服务

对应 `fly.feed.toml` 中唯一的 `server = './apps/server/manager.sh start'`。

职责上，它主要对 RSS 和 OpenAPI / API 调用提供只读访问能力。部署预期是读服务，但代码上它和 web 服务使用同一套 `start` 入口，因此并不是严格的只读进程。

## 总体数据流

可以把主链路概括为：

1. `cron` 进程定时抓取上游 provider 数据
2. `cron` 进程通过本进程的 `ResourcesJobCoordinator` 启动写入任务
3. `cron` 进程写入 Postgres 中的 `users`、`teams`、`resources`
4. `cron` 进程把变更摘要发布到 Redis `NOTIFY_CHANNEL`
5. web `server` 和 feed `server` 订阅该通知，刷新本进程内的 resources 查询缓存
6. 前端、RSS、OpenAPI 请求再从各自服务读取同一份 Postgres 数据

手动抓取和同步由 server / feed 通过内网 HTTP 交给 cron，在同一个协调器中按 provider 去重。
定时任务直接调用本地协调器。两种入口都由 cron 写库并广播变更。

资源大小在存储与输出时采用不同单位：`resources.size` 在 Postgres 和内部查询缓存中以
KiB 保存；`QueryManager.transform()` 在数据库资源离开查询层时统一转换为 bytes。因此
REST API、详情、收藏夹、RSS 和 MCP 对外返回的 `size` 或 `enclosure.length` 均以 bytes
表示。

## 主写链路一：增量插入

### 触发位置

`Executor` 每 5 分钟为各 provider 调用 `queueFetch()`。手动入口是
`POST /admin/provider/:provider/fetch`。

### 执行流程

1. 协调器启动 `resources/jobs.ts` 的 `runFetchJob(sys, platform)`。
2. 根据 provider 取出 `ScraperProviders.get(platform)`。
3. 调用 `provider.fetchLatestResources(sys)` 抓最新资源。
4. `dmhy` / `moe` 会翻页抓取，直到某一页已经没有新的 `providerId`。
5. `ani` 直接抓最新列表，再过滤 DB 中已经存在的 `providerId`。
6. 将抓到的资源转换为 `NewResource`，交给 `upsertResources()` 批量插入或更新。按
   `provider:providerId` 去重后写入用户和字幕组，执行标题标准化、大小转换、分词和 subject 匹配。
7. 将变更的资源 ID 交给 `maintainDuplicatedResources()` 重算重复关系。
8. 如果资源或重复关系发生变化，更新 provider refresh timestamp 并调用 `notifyRefreshedResources()`。

### 同一磁链的主资源

写入去重与 infohash 反查共用 `getMagnetVariants()`，同时匹配 Hex、Base32 的全大写和全小写形式。
同批种子按小写 Hex 磁链归组，写入去重还保留本批实际出现的非标准磁链原文，用于精确匹配。

写入时只在 `is_deleted = false` 的候选中选主。按 `SupportProviders` 顺序
（`dmhy > moe > mikan > ani`）选择来源，同来源选发布时间最早的记录，时间相同选资源
`id` 最小的记录。主资源的 `duplicated_id` 置空，其余候选直接指向主资源。
旧的重复标记和 `is_detail_hidden` 均不影响选主。

### 写入结果

这条链路会写：

- `users`
- `teams`
- `resources`

如果存在重复关系，还会更新其他资源的 `duplicated_id`。

## 主写链路二：同步更新与删标

### 触发位置

`Executor` 每小时为各 provider 调用 `queueSync()`，默认同步第 1 至 10 页。
手动入口是 `POST /admin/provider/:provider/sync`。
`pnpm manager admin sync <provider> [--start <page>] [--end <page>]` 只发送显式指定的页码，省略的边界使用服务端默认值。命令输出任务入队结果。

### 执行流程

1. 协调器启动 `resources/jobs.ts` 的 `runSyncJob(sys, platform, options)`。
2. 调用 `provider.fetchResourcePages(sys, start, end)` 抓指定页区间。
3. 将资源批量交给 `upsertResources()`，插入新记录，并对已有记录逐字段比较和更新：
   - `isDeleted`
   - `href`
   - `magnet`
   - `tracker`
   - `subjectId`
   - `publisherId`
   - `fansubId`
   - `title`
   - `titleAlt`
   - `titleSearch`
   - 重新匹配不到 subject 时，默认保留已有的非空 `subjectId`；只有显式传入
     `resetSubjectId: true` 才会把它清空
4. 对本次抓取窗口执行删标，再统一维护重复关系并通知。

### 删标流程

1. 调用 `markDeletedResources(platform, newResources)`。
2. 以本次抓到的最小和最大 `createdAt` 为边界，在数据库中找出：
   - provider 相同
   - 仍然 `isDeleted = false`
   - 落在同一时间窗口内
   - 但本次抓取结果中不存在的资源
3. 把这些资源统一标记为 `isDeleted = true`。
4. 合并新增、更新和删标的资源 ID，按这些行的当前磁链重算各组主资源。若资源更换磁链，
   旧磁链组需等组内其他资源触发重算才能修正。
5. 有变化时发布一次资源更新通知。

### 写入结果

这条链路会写：

- `resources`

具体包括：

- 插入缺失资源
- 更新已存在资源字段
- 更新去重链
- 逻辑删除缺失资源

## 服务间同步链路

`cron` 写库后，并不会直接刷新其他进程里的内存缓存，而是通过 Redis 通知实现进程间同步。Redis 是松耦合依赖，服务启动时不会等待 Redis 必须可用；如果 Redis 离线，通知发布和订阅会暂时不可用，后台连接循环会定期重试。

### 1. `cron` 负责发布

当 `System.options.profile === 'cron'` 时，`notifyRefreshedResources()` 会：

1. 组织一份通知结构
2. 将其发布到 Redis `NOTIFY_CHANNEL`

通知内容包括：

- `resources.inserted`
- `resources.updated`
- `resources.deleted`
- `duplicated.attached`（从主资源变成重复资源）
- `duplicated.detached`（从重复资源变成主资源）

### 2. `server` 负责订阅

当 `System.options.profile === 'server'` 时，普通 `server` 进程会订阅 Redis 的 `NOTIFY_CHANNEL`。

收到 `NOTIFY_CHANNEL` 后，会调用 `refresh(notification)`。

### 3. Resources 查询缓存刷新

`ResourcesModule.refresh(notification)` 会进一步进入 `QueryManager.onNotifications(notification)`，执行：

1. 清空 Redis 查询缓存和精确查询缓存
2. 根据通知里的 `deleted`、`updated` 和 `duplicated.attached` 移除任务缓存中的旧资源
3. 根据通知里的 `inserted`、`updated` 和 `duplicated.detached` 从数据库加载最新的未删除主资源
4. 把这些资源塞回现有 task 缓存

因此服务间真实的流转关系是：

- Postgres 负责共享持久化数据
- Redis 负责广播资源变更事件
- 各个 `server` 进程负责消费变更并修正本地内存状态

## 详情链路中的例外写入

除了 `cron` 主写链路外，还有一条“读请求触发写入”的例外路径。

### 触发位置

任一 `server` 进程收到以下请求时：

- `/resource/:provider/:id`
- `/detail/:provider/:id`
- `/detail/infohash/:hash`

都会进入 `Resources.details.getByProviderId()` 或 `getByInfoHash()`。

`/detail/infohash/:hash` 先将输入转换成 Hex 和 Base32 两种编码，分别用全大写、全小写的
hash 拼出完整的 `magnet:?xt=urn:btih:<hash>`，在 `resources.magnet` 上精确匹配所有候选。
优先选择与全站列表一致的未删除主资源（`is_deleted = false AND duplicated_id IS NULL`）。
找不到主资源时，依次考虑同一 hash 下的未删除重复资源、删除状态未知的资源和已删除资源。
同一优先级沿用写入去重的来源、发布时间和 ID 排序。只加载选中资源的详情，
不沿旧 `duplicated_id` 跳到其他磁链，也不通过反查修复重复关系。

命中 Redis 时校验资源 ID 和磁链，用本次反查读到的 `isDeleted`、`duplicatedId` 和
`isDetailHidden` 覆盖缓存中的旧状态。普通 provider 详情请求仍按原有缓存周期刷新。
两个详情入口默认均省略顶层 `duplicatedId` 和 `resource.isDetailHidden`，
`internal=true` 时返回这两个字段。隐藏 Web 详情不影响选主和公开 API 的正文。

格式错误返回 `400`，没有匹配返回 `404`，不会回退到前缀扫描。入库时应将 tracker
单独存放，附带额外参数或 hash 大小写混写的存量 magnet 无法通过此接口匹配。

DMHY 的纯数字 ID 会先查询 `resources` 表以补全详情 URL。查询成功但没有对应资源时返回
`404`；数据库超时或连接故障会向上传播，由统一错误处理返回 `5xx`，不会转换成资源不存在。
Provider 详情路由的进程内 memo 仍缓存正常结果，但不缓存抛出的异常，故障恢复后的下一次
请求会重新查询。

### 执行流程

1. 先查 Redis detail cache。
2. Redis 未命中则查 `resources`。
3. 再查 `details` 表。
4. 如果 detail 不存在、已过期，或者资源本身已删除，则回源抓 detail。
5. `insertDetail()` 会把抓到的 detail 写入 `details` 表，并回填 Redis。
6. `fixResourceWithDetail()` 还会顺手做几类修复：
   - 缺失 magnet / tracker 时，直接更新 `resources`
   - 发布者头像缺失时，补写 `users`
   - 字幕组头像缺失时，补写 `teams`
   - 最后再调用一次 `resources.updateResource(...)`，把资源信息重新标准化并重算去重关系

### 影响

这说明：

- web 服务可以在 detail 请求中写 `details`
- web 服务也可能顺手修补 `resources`
- feed 服务由于同样跑 `cli start`，理论上也具备同样能力

但这条路径不是资源主同步链路，只是 detail 请求触发的数据修正链路。

## 手工修正资源 Subject ID

管理员可以通过受 Bearer secret 保护的接口修正单个资源的 Bangumi subject：

```http
PATCH /admin/resource/:provider/:providerId
Content-Type: application/json

{ "subjectId": 123, "force": true }
```

manager CLI 提供对应命令：

```bash
pnpm manager admin patch <provider> <provider-id> \
  [--subject <subject-id>] [--detail <true|false>] [--force] [--url <api-base-url>]
```

manager 默认从 `.env` 或进程环境读取 `ADMIN_SECRET`，并以 `SECRET` 作为兼容回退；需要临时
覆盖时仍可显式传入全局参数 `--secret <secret>`。避免在共享终端或日志环境中显式传入密钥，
因为 pnpm 可能回显展开后的脚本命令。
`--url` 可选，用于指定本地或其他环境的 API 地址；不传时使用 client 的默认线上地址。
至少提供一个修改项。省略 `--subject` 保留现有绑定。省略 `--detail` 保留详情页可见性，传 `true` 显示，传 `false` 隐藏。`--subject` 和 `--detail` 可以在一次请求中修改，同一请求也可加 `--force`。`force: true` 会让 cron 绕过已有
Redis detail cache 和详情过期时间，立即从上游重新抓取并覆盖 detail。
请求由收到 HTTP 调用的 server 通过 `CRON_URL` 转交给 cron 的内网 HTTP 接口执行。传入 `subjectId` 时，cron 会确认
subject 已存在于本地 `subjects` 表，再更新目标资源的 `subject_id`。修改成功后会广播 `resources.updated`
通知并刷新资源查询缓存，同时由 cron 删除对应的 Redis detail cache。详情路由的进程内 memo
不会主动失效，允许继续返回最长 1 小时的既有缓存。cron 不可用时接口返回 `503`，不会降级为
server 直接写库。

该修改不是永久锁定。后续资源同步如果自动匹配到另一个非空 subject，仍可能覆盖手工设置的值；
接口也不支持把 subject ID 清空。

## 三类服务的职责边界

按当前部署约定，可以把职责理解为：

### 1. `fly.server.toml` 的 `server`

主要职责：

- 服务 web 前端读请求
- 订阅 Redis 变更并刷新缓存
- 在 detail 请求中执行少量修补写入

不承担的主职责：

- 定时抓取资源
- 定时插入 / 更新 / 删标 `resources`

### 2. `fly.server.toml` 的 `cron`

主要职责：

- 定时抓取 provider 数据
- 插入新资源
- 更新已有资源
- 逻辑删除缺失资源
- 维护 duplicated 关系
- 发布 Redis 变更通知

这是 `resources` 主写路径的唯一预期执行者。

### 3. `fly.feed.toml` 的 `server`

主要职责：

- 对 RSS、OpenAPI / API 提供读访问
- 订阅 Redis 变更并刷新缓存

部署预期上它不承担主写职责，但代码上仍保留：

- [管理接口](./architecture-overview.md#管理接口)的转发路由
- detail 回填写路径

因此它是“部署上偏只读、代码上非严格只读”的服务。

## 需要特别注意的点

### 1. 资源管理路由

普通 server 和 feed 对外提供带 Bearer 鉴权的 `/admin/*`。抓取、同步和单条资源读写通过 `CRON_URL` 转发给 cron，路径映射见[管理接口](./architecture-overview.md#管理接口)。

### 2. 定时和手动任务共用执行器

`Executor` 在启动时创建一个 `ResourcesJobCoordinator`。定时任务和 cron 上的 HTTP
处理函数共用该实例。一个 provider 在执行抓取或同步时，再次提交会收到 `already_running`。

### 3. `/sync` 链路没有先补 `users/teams`

增量插入链路在落 `resources` 之前会先插 `users`、`teams`。

但 `/sync` 路径里的 `updateResource()` 直接依赖 transform 解析 `publisherId` / `fansubId`。这意味着：

- 它隐含要求对应的发布者和字幕组已经在本地存在
- 否则 transform 失败后，该条资源会被跳过

这属于当前实现上的前置假设。

## 总结

如果只看部署职责，`resources` 的插入、更新、删标主链路都在 `fly.server.toml` 的 `cron` 进程中执行。

服务间的数据流转关系是：

1. `cron` 抓取上游并写 Postgres
2. `cron` 通过 Redis 发布资源变更通知
3. web `server` 和 feed `server` 订阅通知并刷新本地缓存
4. 前端、RSS、OpenAPI 再从各自服务读取共享数据库中的最新数据

如果把代码能力也算上，则还要补一句：

- web 服务和 feed 服务并非绝对只读
- 它们在 detail 回填时可以写 `details`，手动资源管理请求则交给 cron 写入

但这些都不是线上预期的主资源同步职责。

## Web 详情页管理

`GET /admin/resource/:provider/:id` 返回 `{status, resource}`。`resource` 包含资源标识、标题、`subjectId` 和 `isDetailHidden`。`:id` 是规范的来源 ID，例如 DMHY 的数字 ID。查询由 Server 转发至 Cron，直接读取资源行，即使尚无抓取的详情正文也能管理。

`PATCH` 同一路径只修改显式提供的资源字段。提交 `{"isDetailHidden":true}` 关闭该条 Web 详情页，提交 `{"isDetailHidden":false}` 恢复。可以同时传入 `subjectId`；两个字段在同一事务更新。`force: true` 仍用于强制抓取正文。成功响应包含 `resource`、`previous` 和 `changed`，请求强刷时还包含 `detailRefreshed`。

实际修改会删除单条 Redis 详情键并沿用资源更新通知。重复设置同一隐藏状态仍尝试删键，返回 `changed: false`，不重复广播。旧字段 `detail` 会被忽略。空对象、未知字段和受支持字段的错误类型返回 400，记录不存在返回 404。抓取和同步保留管理员设置。公开详情 JSON、列表、RSS、Telegram、MCP 和 DSH 延续原有行为。

### 隐藏和恢复何时生效

PATCH 返回数据库写入后的状态。关闭和恢复均随各层缓存自然刷新生效，各入口可以在不同时间反映同一次修改。缓存命中不会延长详情或月份的进程内有效期。

| 入口 | 缓存何时刷新 |
| --- | --- |
| Web 详情页（HTML、Markdown） | Cron 更新数据库后删除该条资源的 Redis 详情键。Server 按来源和请求路径缓存详情 **1 小时**，长链和短链各自到期；上游详情 API 的成功响应允许 HTTP 缓存 **24 小时**。Web 成功响应的浏览器缓存为 **1 小时**，共享缓存为 **24 小时**，客户端详情查询（含预加载）有效期为 **1 小时**。 |
| 月度 sitemap | 每个 Server 进程按年月缓存一次查询结果，**1 小时**后到期。下次访问该月时，一次 SQL 查询同时过滤已删除、重复和已隐藏的资源。分片按返回的 URL 生成 ETag；缓存期内仍可能对旧 ETag 返回 304。 |
| 列表、搜索建议和收藏夹中的详情入口 | 常规查询结果和收藏夹结果分别缓存 **5 分钟**。资源列表还会复用内存预取任务：每小时清理一次，距上次预取已超过 **2 小时**的任务会被移除。Web 列表响应的浏览器缓存为 **30 秒**，共享 HTTP 缓存为 **60 秒**。这些入口随各层正常刷新，已经打开的页面在再次请求时更新。 |

### 首次发布顺序

1. 保持旧 Web 的临时下架生效，先执行 `0011_resource_detail_visibility.sql`，再上线 Cron 和 Server 管理接口。
2. 管理员用 PATCH 预设需隐藏的记录，并用 GET 核对各条状态。
3. 发布新 Web，清除旧 CDN 中的详情页、Markdown、server function、列表和 sitemap 缓存，包括先前的 404。核对已隐藏资源、同月可见资源和月度分片。
