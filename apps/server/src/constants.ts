export const anonymous = 'anonymous';

/**
 * 通知 resources 变化的 Redis channel
 */
export const NOTIFY_CHANNEL = `notify-resources`;

/**
 * 最大同时存活的资源精确查询任务数量
 */
export const MAX_RESOURCES_TASK_COUNT = 100;

/**
 * 最大同时存活收藏夹个数
 */
export const MAX_COLLECTION_COUNT = 100;

/**
 * 详情信息过期时间
 */
export const DETAIL_EXPIRE = 7 * 24 * 60 * 60;
