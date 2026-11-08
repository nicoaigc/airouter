/**
 * 表驱动限流（FR-13）。
 *
 * 三类策略，都是**固定窗口**（这是 FR-13 明确要求的：
 * 同一策略只允许一种窗口算法，消除旧系统滑动窗口与固定窗口并存的口径冲突）：
 *
 *   fixed_window           全局限流
 *   fixed_window_per_model 按模型分别限流
 *   header_based           按上游响应头反推的实际额度限流
 *
 * ── 为什么这里是内存计数而不是数据库 ──
 * 限流是**高频热路径**上的判断，每个请求都要读一次。放数据库意味着
 * 每请求多一次往返，而限流的目的恰恰是"在压力下保护系统"——
 * 一个需要查库才能判断要不要拒绝的限流器，在压力下自己就是瓶颈。
 *
 * 代价是**多实例部署时钟不共享**（每个实例各自计数，总放行量 = N × 配额）。
 * 这是显式取舍，不是遗漏：本项目默认单实例（NFR-08），
 * 多实例需状态外置，届时限流也要跟着换实现。在单实例约束下，
 * 内存计数是唯一合理选择。
 *
 * ── 为什么"热重建"不用重启 ──
 * `reload()` 可以随时调用，把新配置原子替换进去。计数状态**不清零**——
 * 改阈值不应该把已用的额度还回去，否则"超了就把阈值调大再调回来"
 * 就能无限刷。这是很容易忽略的一点：配置热更新与计数状态是两件事。
 */

/** 策略类型，与 `provider_types.strategy_type` 的取值对应 */
export type RateLimitStrategy = 'fixed_window' | 'fixed_window_per_model' | 'header_based';

export interface RateLimitConfig {
  strategy: RateLimitStrategy;
  /** 窗口长度（秒）。fixed_window 系列必填 */
  windowSeconds: number;
  /** 窗口内允许的最大请求数 */
  maxRequests: number;
  /**
   * header_based 用：从上游响应头读"剩余额度"。
   * 值为 true 时启用（头名固定几个常见形式，见 parseRemainingQuota）。
   */
  useUpstreamHeaders?: boolean;
}

export interface RateLimitVerdict {
  allowed: boolean;
  /** 本次拒绝时的建议等待秒数，用于 Retry-After */
  retryAfterSeconds?: number;
  /** 当前窗口剩余可用次数（allowed=false 时是 0） */
  remaining?: number;
  /** 命中的策略名，便于日志与排障 */
  strategy?: RateLimitStrategy;
  /** 用于日志：这条请求为什么被算在某个桶里 */
  bucketKey?: string;
}

/** 内部计数桶 */
interface Bucket {
  count: number;
  /** 窗口起点（毫秒） */
  windowStart: number;
}

/**
 * 限流器实例。
 *
 * 用类而不是纯函数：它**有状态**（计数桶 + 配置），
 * 纯函数会让调用方被迫自己管状态，那是把复杂度推给每个调用点。
 */
export class RateLimiter {
  private configs: RateLimitConfig[] = [];
  private readonly buckets = new Map<string, Bucket>();
  /**
   * 上游报告"已耗尽"的桶。与本地计数分开存 ——
   * 本地计数是"我们发了多少次"，这个是"上游说还能发多少"，
   * 两个事实来源不同，混在一起会让排障时分不清是谁拦的。
   */
  private readonly upstreamExhausted = new Map<string, boolean>();
  /** 上一次清理过期桶的时间，避免每个请求都全表扫描 */
  private lastSweep = 0;
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    // 注入时钟：测试里要能"快进 5 小时"而不真等
    this.now = opts.now ?? Date.now;
  }

  /**
   * 加载策略（可随时调用，原子替换）。
   *
   * 计数桶刻意不清空 —— 见文件头注释。
   */
  load(configs: RateLimitConfig[]): void {
    this.configs = configs.filter((c) => c.maxRequests > 0 && c.windowSeconds > 0);
  }

  /** 当前生效的策略数（管理面展示用） */
  get size(): number {
    return this.configs.length;
  }

  /**
   * 判断是否放行。**会消耗额度**（allowed=true 时计数 +1）。
   *
   * 为什么"判断"和"计数"是一个动作：分成两个方法的话，
   * 调用方总有分支会漏掉其中一个 —— 漏了计数就是限流失效，
   * 漏了判断就是白限。合成一个动作，错不了。
   */
  check(input: {
    clientKeyPk: string;
    model: string;
    /**
     * 上游响应头。**注意这是"上一次请求"的响应头**，不是本次的 ——
     * 本次请求发出前不可能知道本次的上游响应头。
     *
     * header_based 策略因此天生滞后一拍：它靠上游上次报的剩余额度
     * 来决定这次要不要放行。这不是实现缺陷，是这个策略的固有性质，
     * 见 `recordUpstreamRemaining` 的注释。
     */
    upstreamHeaders?: Record<string, string>;
  }): RateLimitVerdict {
    if (this.configs.length === 0) return { allowed: true };

    const nowMs = this.now();
    this.maybeSweep(nowMs);

    /**
     * 返回**最后一个策略**的判定结果，而不是光秃秃的 `{ allowed: true }`。
     *
     * 这里踩过一次：所有策略都放行时直接 `return { allowed: true }`，
     * 于是 `remaining` / `strategy` 全丢了 —— 客户端永远拿不到
     * `X-RateLimit-Remaining`，接入方无法自行调节速率，
     * 只能靠撞 429 来试探。而"能提前知道还剩多少"正是这类头的全部意义。
     *
     * 多条策略并存时取最后一条是任意的，但必须**明确**：
     * 对外只暴露一个数字，多条策略的语义是"同时满足"，
     * 真正该暴露的是其中最紧的那条。这里记录其 strategy 便于排查。
     */
    let last: RateLimitVerdict = { allowed: true };
    for (const cfg of this.configs) {
      const bucketKey = this.keyFor(cfg, input);
      const verdict = this.consume(cfg, bucketKey, nowMs, input.upstreamHeaders);
      if (!verdict.allowed) return verdict;
      last = verdict;
    }
    return last;
  }

  /**
   * 记录上游报告的剩余额度（header_based 策略用）。
   *
   * **为什么必须单独一个方法、不能用请求头直接判**：
   * 限流判断发生在**请求发出之前**，而上游响应头在**响应回来之后**才有。
   * 想在同一次请求里"先看上游剩余再决定发不发"在时间上不可能。
   *
   * 所以 header_based 的真实语义是：
   *   上一次上游说剩 0 → 这一次直接拒（省掉一次注定 429 的往返）
   *   上一次上游说还剩很多 → 本次照发
   *
   * 这个滞后是策略本身的性质，不是缺陷。要精确控制就得用本地计数
   * （fixed_window），两者互补而不是替代。
   *
   * 返回 `true` 表示这次记录让该桶进入"上游已耗尽"状态。
   */
  recordUpstreamRemaining(input: {
    clientKeyPk: string;
    model: string;
    remaining: number | null;
  }): void {
    if (input.remaining === null) return;
    /**
     * 按 strategy 找，不按 useUpstreamHeaders 找。
     *
     * `useUpstreamHeaders` 只有走 `parseRateLimitConfig` 时才会被设上；
     * 测试或代码里直接构造 config 时容易漏。而"是不是 header_based"
     * 由 strategy 唯一决定 —— 用它判断才不会被一个默认值绊住。
     */
    const cfg = this.configs.find((c) => c.strategy === 'header_based');
    if (!cfg) return;

    const key = this.keyFor(cfg, { clientKeyPk: input.clientKeyPk, model: input.model });
    this.upstreamExhausted.set(key, input.remaining === 0);
  }

  /** 只读查询：不消耗额度。给"还剩多少"这类展示用 */
  peek(input: { clientKeyPk: string; model: string }): { limit: number; remaining: number; resetSeconds: number } | null {
    const cfg = this.configs[0];
    if (!cfg) return null;
    const key = this.keyFor(cfg, input);
    const bucket = this.buckets.get(key);
    const nowMs = this.now();

    if (!bucket || this.isExpired(bucket, cfg, nowMs)) {
      return { limit: cfg.maxRequests, remaining: cfg.maxRequests, resetSeconds: cfg.windowSeconds };
    }
    return {
      limit: cfg.maxRequests,
      remaining: Math.max(0, cfg.maxRequests - bucket.count),
      resetSeconds: Math.max(0, Math.ceil((bucket.windowStart + cfg.windowSeconds * 1000 - nowMs) / 1000)),
    };
  }

  /** 清空所有计数（测试用；生产不该调用） */
  reset(): void {
    this.buckets.clear();
    this.upstreamExhausted.clear();
    this.lastSweep = 0;
  }

  /** 桶的键：不同策略的维度不同 */
  private keyFor(cfg: RateLimitConfig, input: { clientKeyPk: string; model: string }): string {
    switch (cfg.strategy) {
      case 'fixed_window_per_model':
        /**
         * 按 (客户端, 模型) 分桶。
         *
         * 不加 clientKeyPk 的话，两个客户端会共用配额 ——
         * 单人自用也许能忍，但一旦有一个失控的客户端，
         * 它会吃掉全部额度，表现是"另一个客户端莫名其妙被限流"。
         */
        return `m:${input.clientKeyPk}:${input.model}`;
      case 'header_based':
        // 上游额度是按 Key 算的，所以维度是客户端 Key + 模型
        return `h:${input.clientKeyPk}:${input.model}`;
      case 'fixed_window':
      default:
        return `g:${input.clientKeyPk}`;
    }
  }

  private isExpired(bucket: Bucket, cfg: RateLimitConfig, nowMs: number): boolean {
    return nowMs - bucket.windowStart >= cfg.windowSeconds * 1000;
  }

  private consume(
    cfg: RateLimitConfig,
    key: string,
    nowMs: number,
    upstreamHeaders?: Record<string, string>,
  ): RateLimitVerdict {
    let bucket = this.buckets.get(key);
    if (!bucket || this.isExpired(bucket, cfg, nowMs)) {
      /**
       * 新窗口从**当前时刻**开始，而不是对齐到整点。
       *
       * 对齐整点会让窗口切换出现"两倍流量"的瞬间：
       * 23:59:59 用完 1500 次，00:00:00 立刻又是 1500 次。
       * 从当前时刻开始是标准做法，代价是"窗口边界因人而异"，
       * 但这个代价远小于双倍流量。
       */
      bucket = { count: 0, windowStart: nowMs };
      this.buckets.set(key, bucket);
    }

    /**
     * header_based：**上一次**上游报"剩余 0"时直接拒绝。
     *
     * 为什么是"上一次"：限流判断在请求发出前，那时拿不到本次的上游响应头。
     * 所以我们维护"上游已耗尽"这个状态，靠它挡下一次。
     * 省掉的是一次注定被上游 429 的往返 —— 这正是这个策略的全部价值。
     *
     * 优先用当前传入的 headers（若调用方在别处已经拿到），
     * 否则回退到状态表。两者都取严格判定。
     */
    if (cfg.strategy === 'header_based') {
      const fromHeaders = parseUpstreamRemaining(upstreamHeaders);
      const exhausted = fromHeaders !== null ? fromHeaders === 0 : this.upstreamExhausted.get(key) === true;

      if (exhausted) {
        return {
          allowed: false,
          retryAfterSeconds: cfg.windowSeconds,
          remaining: 0,
          strategy: cfg.strategy,
          bucketKey: key,
        };
      }
    }

    const limit = cfg.maxRequests;
    if (bucket.count >= limit) {
      const resetInMs = bucket.windowStart + cfg.windowSeconds * 1000 - nowMs;
      return {
        allowed: false,
        /**
         * Retry-After 至少 1 秒：给 0 会被客户端理解成"立刻重试"，
         * 于是它会在同一秒内再打一次，把这个拒绝变成正反馈。
         */
        retryAfterSeconds: Math.max(1, Math.ceil(resetInMs / 1000)),
        remaining: 0,
        strategy: cfg.strategy,
        bucketKey: key,
      };
    }

    bucket.count += 1;
    return {
      allowed: true,
      remaining: limit - bucket.count,
      strategy: cfg.strategy,
      bucketKey: key,
    };
  }

  /**
   * 惰性清理过期桶。
   *
   * 每 60 秒最多一次：不清会内存泄漏（每个新客户端 Key 一个桶），
   * 但每个请求都清会让热路径变成 O(桶数)。
   */
  private maybeSweep(nowMs: number): void {
    const SWEEP_INTERVAL_MS = 60_000;
    if (nowMs - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = nowMs;

    // 用最长窗口作为过期判据：短窗口的桶必然也已过期
    const maxWindowMs = Math.max(...this.configs.map((c) => c.windowSeconds * 1000), 0);
    if (maxWindowMs === 0) return;

    for (const [k, b] of this.buckets) {
      if (nowMs - b.windowStart >= maxWindowMs) this.buckets.delete(k);
    }
  }
}

/**
 * 从上游响应头解析剩余额度。
 *
 * 只认明确表示"剩余"的头，不根据 limit 与已用量反推 ——
 * 上游口径不一致时反推出来的数比没有更糟（会误导使用者）。
 */
export function parseUpstreamRemaining(headers: Record<string, string> | undefined | null): number | null {
  if (!headers) return null;
  const keys = [
    'x-ratelimit-remaining-requests',
    'x-ratelimit-remaining',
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

/**
 * 把 `provider_types` 表里的一行翻译成限流配置。
 *
 * 为什么单独一个函数：配置来自数据库的 JSON，形状不可信。
 * 解析失败要**返回 null 而不是抛错** —— 一条坏配置不该让整个服务起不来，
 * 更不该让所有请求 500。跳过它并记日志，是"配置坏了但服务还活着"。
 */
export function parseRateLimitConfig(
  typeKey: string,
  strategyType: string,
  config: Record<string, unknown> | null,
): RateLimitConfig | null {
  if (!config) return null;

  const knownStrategies: RateLimitStrategy[] = ['fixed_window', 'fixed_window_per_model', 'header_based'];
  if (!knownStrategies.includes(strategyType as RateLimitStrategy)) return null;

  const windowSeconds = Number(config.window_seconds ?? config.windowSeconds ?? 0);
  const maxRequests = Number(config.max_requests ?? config.maxRequests ?? 0);

  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;
  if (!Number.isFinite(maxRequests) || maxRequests <= 0) return null;

  void typeKey;
  return {
    strategy: strategyType as RateLimitStrategy,
    windowSeconds: Math.floor(windowSeconds),
    maxRequests: Math.floor(maxRequests),
    ...(strategyType === 'header_based' ? { useUpstreamHeaders: true } : {}),
  };
}
