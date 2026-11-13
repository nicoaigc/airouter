/**
 * 流式 usage 的旁路采集（D-54）。
 *
 * ── 为什么单独成文件 ──
 * 两个数据面入口（OpenAI 的 `chat-routes`、Anthropic 的 `anthropic-routes`）
 * 都要在转发 chunk 之前把 usage 抠出来，逻辑一模一样：
 *
 *   1. 每个 chunk 先喂累积器，再转发
 *   2. 只有成功终态才把结果写进日志
 *
 * 但这件小事嵌在大路由里要占 20 行、两个入口各写一遍，而两个文件都贴着
 * 800 行门禁。抽出来的更重要理由是**口径**：一旦两处各写一份，迟早会
 * 出现"流式算 native、非流式算 estimated"这种漂移，而统计页正是靠
 * 这个字段分桶的。
 *
 * ── 为什么必须在转发前读 ──
 * 数据一旦写给客户端，服务端手里就没有副本了（零正文存储）。想事后
 * 补扫是不成立的。
 */

import { createUsageAccumulator, type NormalizedUsage } from './usage';

export interface StreamUsageTap {
  /** 喂一个上游 chunk 的 JSON 文本。**必须在转发之前调用** */
  feed: (chunk: string) => void;
  /**
   * 取终态要写进日志的 usage。
   *
   * 传 `ok = false` 时返回 `undefined` —— 意思是"这次别写 usage 字段"，
   * 而不是"写 0"。失败/中断的请求拿不到上游的统计块，硬报 0 会让
   * 人以为"这次没消耗 token"，于是往配额和计费方向排查，
   * 而真相是**我们不知道**。留空由 `usage_mode=unknown` 表达。
   */
  forLog: (ok: boolean) => { usage?: NormalizedUsage };
}

export function createStreamUsageTap(): StreamUsageTap {
  const acc = createUsageAccumulator();
  return {
    feed: (chunk: string) => acc.feed(chunk),
    forLog: (ok: boolean) => (ok ? { usage: acc.result() } : {}),
  };
}
