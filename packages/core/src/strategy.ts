/**
 * 选路策略与配额排除（FR-10 / FR-11 / FR-15）。
 *
 * 三种策略（PRD FR-10）：round_robin / random / least_conn。
 *
 * 为什么默认是「按优先级顺序」而不是 round_robin：
 * PRD 的核心诉求是「主备切换」——用户配了 priority，就是明确表达了
 * "先用这个，它挂了再用那个"。round_robin 会把这个意图抹平，
 * 让主备变成负载均衡，这通常不是使用者想要的。
 * 因此策略只在**同优先级内**生效，跨优先级仍严格按 priority 升序。
 */

/** 选路顺序策略。与 index.ts 里那个 `RoutingStrategy` 接口不同：
 *  那个是"给一组候选排序"的能力抽象，这个是配置里的策略枚举值。 */
export type RouteOrdering = 'priority' | 'round_robin' | 'random' | 'least_conn';

export interface OrderableCandidate {
  keyPk: string;
  priority: number;
}

/**
 * 按优先级分组后再组内洗牌/轮转。
 *
 * 不做全局轮转，是因为那会破坏 priority 的语义。
 * 例：priority 10/20 两条，全局轮转会变成"先 20 再 10"，
 * 使用者配置的主备关系被反转了。
 */
export function arrangeCandidates<T extends OrderableCandidate>(
  candidates: T[],
  strategy: RouteOrdering,
  deps: {
    /** round_robin 用：同优先级组内的起始偏移 */
    rrCursor?: (groupKey: string, size: number) => number;
    random?: () => number;
    /**
     * least_conn 用：读某个候选**当前的在途请求数**。
     *
     * 不传时 least_conn 退化为稳定序（而不是随机或轮转）：
     * 在没有度量数据的情况下，"按 keyPk 排序"至少是可复现的，
     * 用它冒充负载均衡才是更坏的做法 —— 看板上会显示"策略=least_conn"
     * 而实际行为是"总打第一个"，正是 round_robin 之前踩过的那个坑。
     */
    inflight?: (c: T) => number;
  } = {}
): T[] {
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority || a.keyPk.localeCompare(b.keyPk));
  if (strategy === 'priority') return sorted;

  // 按 priority 分组，保持组的先后顺序
  const groups = new Map<number, T[]>();
  for (const c of sorted) {
    const g = groups.get(c.priority);
    if (g) g.push(c);
    else groups.set(c.priority, [c]);
  }

  const out: T[] = [];
  for (const [priority, group] of groups) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    if (strategy === 'random') {
      const rnd = deps.random ?? Math.random;
      const arr = [...group];
      // Fisher-Yates：原地洗牌，避免 sort(() => rnd() - 0.5) 那种有偏写法
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rnd() * (i + 1));
        [arr[i], arr[j]] = [arr[j]!, arr[i]!];
      }
      out.push(...arr);
      continue;
    }
    if (strategy === 'round_robin') {
      const offset = deps.rrCursor ? deps.rrCursor(String(priority), group.length) : 0;
      const n = group.length;
      for (let i = 0; i < n; i += 1) out.push(group[(offset + i) % n]!);
      continue;
    }
    if (strategy === 'least_conn') {
      /**
       * least_conn：同优先级组内按在途数升序，相等时按 keyPk 稳定。
       *
       * ── 为什么它是长流场景的正确选择 ──
       * round_robin 按**请求数**轮转，但流式请求的**持续时间**差异极大
       * （快的一个 2 秒结束，慢的挂着跑几分钟）。按请求数轮转意味着：
       * 第 1 条慢流还压着 Key A 时，第 K+1 条请求又把 Key A 排到了第一位 ——
       * 于是 A 上堆了 2 条、B 上 0 条，round_robin 的"均匀"只发生在计数上，
       * 不发生在真实负载上。压测里看不出差别（都是短请求），
       * 真实使用中（长流 + tool_call）就表现为"个别 Key 总在排队"。
       *
       * `inflight` 由调用方在**投递前** begin、**收尾后** release，
       * 因此这里读到的是"此刻正在占用"的真实条数。相等时用 keyPk 兜底，
       * 保证同一批候选的排序可复现（否则测试无法断言，运维也无法解释
       * "为什么这次选了 B 而不是 A"）。
       *
       * 稳定性还依赖 JS 的 sort 是稳定排序（ES2019 起强制要求）：
       * 传入时已按 keyPk 排好，判等时保持原序即可。
       */
      if (!deps.inflight) {
        out.push(...group);
        continue;
      }
      const arr = [...group].sort((a, b) => {
        const d = deps.inflight!(a) - deps.inflight!(b);
        return d !== 0 ? d : a.keyPk.localeCompare(b.keyPk);
      });
      out.push(...arr);
      continue;
    }
    // 未知策略：保持确定性原序，绝不静默改行为
    out.push(...group);
  }
  return out;
}

/**
 * 排除不可用候选（FR-11 / FR-15）。
 *
 * 三种排除原因必须**分别记录**，不能合并成一个布尔值：
 *  - quota：配额耗尽，等窗口重置可恢复
 *  - circuit：熔断打开，等冷却期可恢复
 *  - disabled：被人工停用，只有人来能恢复
 * 合并后运维无法判断"应当等一会还是应当去改配置"。
 */
export type ExclusionReason = 'quota_exhausted' | 'circuit_open' | 'disabled';

export interface Excluded<T> {
  candidate: T;
  reason: ExclusionReason;
}

export interface PartitionResult<T> {
  usable: T[];
  excluded: Array<Excluded<T>>;
}

export function partitionUsable<T extends { keyPk: string }>(
  candidates: T[],
  check: (c: T) => ExclusionReason | null
): PartitionResult<T> {
  const usable: T[] = [];
  const excluded: Array<Excluded<T>> = [];
  for (const c of candidates) {
    const reason = check(c);
    if (reason) excluded.push({ candidate: c, reason });
    else usable.push(c);
  }
  return { usable, excluded };
}

/**
 * 配额窗口：固定窗口计数（FR-13：同一策略只允许一种窗口算法）。
 *
 * 为什么不用滑动窗口：旧系统的口径冲突正是"滑动与固定并存"。
 * 选固定窗口是因为它可以用一条 UPSERT 原子累加（与 FR-12 一致），
 * 而滑动窗口需要读整个窗口的计数，在单条 SQL 内无法原子完成。
 * 代价是窗口边界处的突发（双倍配额），这是明确接受的取舍。
 */
export interface QuotaConfig {
  /** 窗口长度（秒）。0 表示不限制。 */
  windowSeconds: number;
  /** 窗口内允许的请求数。0 表示不限制。 */
  maxRequests: number;
}

export const UNLIMITED_QUOTA: QuotaConfig = { windowSeconds: 0, maxRequests: 0 };

/** 把时刻对齐到固定窗口起点（UTC 秒级对齐，不依赖本地时区） */
export function windowStart(at: Date, windowSeconds: number): Date {
  if (windowSeconds <= 0) return at;
  const ms = windowSeconds * 1000;
  return new Date(Math.floor(at.getTime() / ms) * ms);
}

export interface QuotaState {
  windowStart: Date;
  count: number;
  config: QuotaConfig;
}

/** 是否已超配额。窗口已滚动时视为未超（新窗口从 0 开始）。 */
export function isQuotaExhausted(state: QuotaState | null, at: Date): boolean {
  if (!state) return false;
  if (state.config.maxRequests <= 0) return false;
  const currentWindow = windowStart(at, state.config.windowSeconds);
  if (currentWindow.getTime() !== state.windowStart.getTime()) return false;
  return state.count >= state.config.maxRequests;
}

/**
 * 解析上游配额响应头（FR-15）。
 *
 * 只认明确表示"剩余"的头。刻意不根据 limit 与已用量反推 ——
 * 上游口径不一致时反推出来的数会比真实值更不可信。
 *
 * 参数收 `undefined`：**这不是防御性编程，是修一个真实 500**。
 * 原先签名是 `Record<string, string>`，看着安全，但 TypeScript 的
 * 必填参数只约束调用方，不约束运行时的值。任何注入的投递实现
 * （测试桩、未来的插件）漏给 headers，这里就 `Cannot read properties
 * of undefined (reading 'x-ratelimit-...')` → 整个请求 500。
 *
 * 更关键的是：**解析配额头是可选增强，不该有能力让主链路失败**。
 * 一个"上游没给配额头"的正常情况，没有任何理由变成 500。
 */
export function parseRemainingQuota(headers: Record<string, string> | undefined | null): number | null {
  if (!headers) return null;
  const keys = [
    'x-ratelimit-remaining-requests',
    'modelscope-ratelimit-remaining',
    'anthropic-ratelimit-requests-remaining',
  ];
  for (const k of keys) {
    const raw = headers[k];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return null;
}
