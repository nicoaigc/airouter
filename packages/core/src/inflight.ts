/**
 * 在途请求计数（least_conn 策略的度量基础）。
 *
 * ── 为什么单独一个文件 ──
 * `arrangeCandidates` 里 `least_conn` 一直是「退化为原序」，原因不是排序写不出来，
 * 而是**没有"当前这个 Key 上还压着几条请求"这个数**。没有度量就没有 least_conn。
 *
 * ── 为什么按 keyPk 而不是 keyPk::model ──
 * 熔断按 `(keyPk, model)` 计，因为一个 Key 在模型 A 上挂掉不代表模型 B 也挂。
 * 但**负载是 Key 自身的属性**：同一个 Key 打两个模型，占的是同一份并发额度、
 * 同一条上游连接池。按 model 分开计会让「Key 上实际压着 5 条」被拆成 5 个 1，
 * least_conn 于是看不到拥塞。
 *
 * ── 为什么 begin() 返回 release 闭包，而不是暴露 acquire / release 两个方法 ──
 * 一次性释放是这里唯一的安全性要求，而"忘了 release"的代价是**永久泄漏**：
 * 计数只增不减，该 Key 之后永远不会被 least_conn 选中 ——
 * 表现为"某些 Key 明明健康却再也不被使用"，且日志里没有任何异常。
 *
 * 让 release 幂等（内部一个布尔闸门）能挡住最常见的一类错误：
 * 失败分支和 finally 各释放了一次。重复减会让计数变成负数，
 * 该 Key 就被永久置顶，比泄漏更糟（所有流量压到它身上）。
 */
export interface InflightTracker {
  /**
   * 标记一条请求开始占用该 Key。
   * 返回的释放函数**幂等**：重复调用只生效一次。
   */
  begin(keyPk: string): () => void;
  /** 当前在途数（未记录视为 0） */
  get(keyPk: string): number;
  /** 全部非零条目，按在途数降序（运维排查用） */
  snapshot(): Array<{ keyPk: string; inflight: number }>;
  /** 全部在途总数 */
  total(): number;
  /** 仅供测试：清空 */
  reset(): void;
}

export function createInflightTracker(): InflightTracker {
  const counts = new Map<string, number>();

  return {
    begin(keyPk: string): () => void {
      counts.set(keyPk, (counts.get(keyPk) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const cur = counts.get(keyPk) ?? 0;
        /**
         * 归零即删除条目，而不是留一个 0。
         *
         * 两个理由：
         *  1. `snapshot()` 是给运维看的，一堆 0 会让"谁在忙"看不出来；
         *  2. 条目数与 Key 总数同阶（单人规模几十个），不删也不至于泄漏，
         *     但删除能让「这个 Key 从没被用过」与「用过但已空闲」在快照里同形 ——
         *     这两种情况对 least_conn 的判定确实等价，看板也不该区分。
         */
        if (cur <= 1) counts.delete(keyPk);
        else counts.set(keyPk, cur - 1);
      };
    },

    get(keyPk: string): number {
      return counts.get(keyPk) ?? 0;
    },

    snapshot(): Array<{ keyPk: string; inflight: number }> {
      return [...counts.entries()]
        .map(([keyPk, inflight]) => ({ keyPk, inflight }))
        .sort((a, b) => b.inflight - a.inflight || a.keyPk.localeCompare(b.keyPk));
    },

    total(): number {
      let sum = 0;
      for (const n of counts.values()) sum += n;
      return sum;
    },

    reset(): void {
      counts.clear();
    },
  };
}
