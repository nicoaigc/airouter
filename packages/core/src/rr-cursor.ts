/**
 * round_robin 游标（跨请求递增）。
 *
 * ── 为什么需要这个文件 ──
 * `arrangeCandidates` 早就支持 `round_robin`，但它把「起始偏移」委托给
 * `deps.rrCursor`，而三处调用点**都没传**这个依赖 ——
 * 于是 offset 恒为 0，`round_robin` 和 `priority` 行为完全一样：
 * 每次请求都从 sortOrder 第一个 Key 开始。
 *
 * 后果（实测）：7 个 Key 的账号下，平均 fallback 2.95 次 ——
 * Key #1 被反复冲击，一旦它限流/抽风，每次请求都要先撞它一次，
 * 再逐个往后换。#2~#7 长期闲置。
 *
 * ── 为什么游标要跨请求保留 ──
 * 单次请求内轮转没有意义（一次请求只会按顺序试候选）。
 * 轮转的价值在于「第 N 个请求从第 N mod K 个 Key 开始」，
 * 从而把压力摊到全部 Key 上。所以游标必须是进程级、按分组键独立累加。
 *
 * ── 为什么按「分组键」而不是全局一个计数器 ──
 * 不同 alias / 不同 priority 组的候选数量不同。共用一个计数器会让
 * 各组的偏移互相干扰，出现"某组永远从同一个位置开始"的退步。
 * 键用 `alias::priority` 最贴合 `arrangeCandidates` 的分组语义。
 */
export interface RoundRobinCursor {
  /**
   * 取下一个偏移。
   *
   * @param groupKey 分组键（调用方用 `alias::priority`）
   * @param size 该组大小；调用方保证 > 0
   * @returns 落在 `[0, size)` 的偏移
   */
  next(groupKey: string, size: number): number;
  /** 仅供测试：读取当前计数 */
  peek(groupKey: string): number;
  reset(): void;
}

export function createRoundRobinCursor(): RoundRobinCursor {
  const counters = new Map<string, number>();
  return {
    next(groupKey: string, size: number): number {
      if (size <= 0) return 0;
      const cur = counters.get(groupKey) ?? 0;
      const offset = cur % size;
      /**
       * 用 `cur + 1` 而不是 `offset + 1` 递增。
       *
       * 若写 `set(key, offset + 1)`，当组大小从 7 变成 3 时，
       * 计数器会被"压平"回 0~2，轮转节奏丢失。保留单调递增的原始计数，
       * 才能保证跨组大小变化时仍大致均匀。
       *
       * 溢出保护：JS 数字到 2^53 才失精度，按每秒 1000 请求算要跑 28 万年，
       * 这里不做取模压缩，避免引入"什么时候归零"的额外状态。
       */
      counters.set(groupKey, cur + 1);
      return offset;
    },
    peek(groupKey: string): number {
      return counters.get(groupKey) ?? 0;
    },
    reset(): void {
      counters.clear();
    },
  };
}
