# 资源与收藏夹分页

HTTP API 和客户端 SDK 将资源查询的分页信息统一放在 `pagination` 中：

```ts
interface PaginationResult {
  page: number;
  pageSize: number;
  complete: boolean;
}
```

`page` 从 `1` 开始，`pageSize` 是请求的每页条数，实际返回的资源可能更少。
`complete: true` 仅表示当前页之后没有更多匹配资源，不保证调用方已经取得之前各页。

## 资源查询

资源列表支持 `/resources`、`/resources/:page`、`/resources/:provider` 和
`/resources/:provider/:page`。provider 路径始终限定资源来源，例如
`/resources/dmhy?page=2` 查询動漫花園的第 2 页资源。

全站查询仅返回去重后的资源。指定单一有效来源时，返回该来源的全部匹配资源，包括重复资源。
依次采用路径、请求正文、URL 查询参数中第一个有效的 `provider`。旧参数 `duplicate` 已移除，传入时忽略。

路径页码必须由十进制数字组成且大于等于 `1`；有效路径页码优先于 query 和 JSON 请求体中的
`page`。路径缺失或非法（例如 `2abc`、`2.5`、`0`）时，沿用 query、请求体、默认第 `1` 页的
解析顺序。例如 `/resources/2?page=7` 返回第 2 页，`/resources/2abc?page=7` 返回第 7 页。
路径分页同样受下述深分页上限限制。

`GET /resources` 返回 `resources`、`pagination` 和 `filter` 等字段，移除了与 `resources`
同级的旧 `complete` 字段。SDK `fetchResources` 成功时同样使用 `result.pagination`：

```ts
import { fetchResources } from '@animegarden/client';

const result = await fetchResources({ subject: 1234, page: 1, pageSize: 100 });

if (result.ok) {
  console.log(result.resources);
  console.log(result.pagination.page, result.pagination.pageSize, result.pagination.complete);
}
```

### SDK 连续拉取

服务端要求每个请求满足 `page × pageSize <= 1000`，超出时返回 HTTP 400。这个限制仍适用于
单页查询和显式指定的起始页。要获取超过 1000 条资源，直接使用 `count`，无需自行递增页码。

```ts
const result = await fetchResources({ subject: 1234, count: -1 });
```

- 省略 `count` 时只查一页。`count: -1` 查完所有匹配资源。正数表示累计去重后的目标条数，
  达到目标后保留整个末批，因此结果可能多于目标，`pagination.complete` 也可能仍为 `false`。
  `count: 0` 只读取首批元数据，返回空资源列表。
- 自动拉取默认每批 1000 条。首批使用调用方的筛选条件和起始页。续查使用上一批最旧的
  `createdAt` 作为包含边界的 `before`，始终从这个时间窗口的第一页读取，按 `href` 去重。
  `filter` 和 `timestamp` 保留首批响应值。
- `pagination.page` 和 `progress` 的 `page` 从起始页开始，只有新增资源才推进批次编号。
  `progress` 中的 `url` 和 `searchParams` 对应实际请求。失败保留部分结果，详见[错误模型](./error-model.md)。
- 显式 `pageSize` 控制常规批次大小。如果整批都在同一毫秒，下一批扩大到 1000 条，
  同时读取该毫秒和更早的资源。如果同一毫秒已经读满 1000 条，`before` 前移 1 毫秒。
  旧接口没有快照隔离，同一毫秒超过 1000 条时可能漏掉超出的记录。
  [生产库统计](../web/resources-pagination.md#时间边界)记录了实际的时间戳分布。

## 收藏夹查询

`GET /collection/{hash}` 和 SDK `fetchCollection` 的每个 `results[i]` 对应 `filters[i]`，结构为：

```ts
type CollectionResourcePage = {
  resources: Resource[];
  pagination: PaginationResult;
  filter: ResolvedFilterOptions | undefined;
};
```

每个筛选条件默认查询第 `1` 页，每页最多 `1000` 条。收藏夹接口没有新增 `page` 或 `pageSize`
入参，也没有与 `resources` 同级的 `complete` 字段。

需要更多资源时，可复用 `filters[i].searchParams` 中的筛选条件，调用 `fetchResources({ ...filter, count: -1 })`。

客户端 `CollectionFilter` 的查询结果态也使用 `resources` 和 `pagination`。
这两个字段属于查询结果元数据，提交收藏夹以及计算收藏夹哈希时均会排除，不属于保存的筛选条件。
旧收藏夹的结构化筛选字段 `duplicate` 同样不参与提交和哈希计算。已有链接仍按原哈希读取，
服务端和 SDK 读取旧数据时都会移除该字段，保留原始 `searchParams` 和其他扩展字段。

## 破坏性变更迁移

旧字段不再保留兼容别名，需要同步更新调用方、响应样例和测试断言：

| 位置                          | 旧路径                       | 新路径                                  |
| ----------------------------- | ---------------------------- | --------------------------------------- |
| HTTP `/resources` 响应        | `result.complete`            | `result.pagination.complete`            |
| 收藏夹结果项                  | `result.results[i].complete` | `result.results[i].pagination.complete` |
| `CollectionFilter` 查询结果态 | `filter.complete`            | `filter.pagination.complete`            |

SDK `fetchResources` 已有的 `result.pagination.*` 路径保持不变。
若手动构造收藏夹结果项或 `CollectionFilter` 查询结果态，需要提供完整的
`pagination: { page, pageSize, complete }`，不能只移动 `complete` 字段。
