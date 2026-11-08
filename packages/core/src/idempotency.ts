/**
 * 请求级幂等键（FR-22）。
 *
 * ── 一个必须先讲清的冲突 ──
 *
 * FR-22 要求「同一 Idempotency-Key 在 TTL 内重放，返回首次结果而不重复转发」。
 * 这意味着必须**把首次的响应体留着**。
 *
 * 但 D-14 / FR-18 是硬约束：**请求与响应正文一律不落库、不落盘，
 * 且不提供开启开关**。NR-28 还专门写了「不通过存正文兜底」。
 *
 * 这两条直接对撞。本实现的取舍是：
 *
 *   **幂等缓存只存内存，永不落库。**
 *
 * 理由：
 *  1. 落库就等于在数据库里造了一个"正文副本"，且会随保留期长期存在 ——
 *     这正是 D-14 要消除的东西。为了幂等而破例，等于用一个 Should 级
 *     功能推翻一个 Must 级的隐私决策，优先级完全错了。
 *  2. 内存缓存的生命周期与进程一致，重启即失效。代价是"重启后重放
 *     会真的重新转发一次" —— 但这个窗口很小（TTL 通常 5 分钟），
 *     且比"所有响应体永久躺在库里"的代价小得多。
 *  3. 单实例部署（NFR-08）下内存缓存完全够用。
 *
 * 这个取舍写进代码而不是只写在文档里，因为下一个改这里的人
 * 很可能第一反应就是"加个表持久化一下更可靠"。
 *
 * ── 三个容易做错的地方 ──
 *
 *  ① **缓存键必须含客户端 Key**。只用 Idempotency-Key 的话，
 *     两个客户端用了同样的键（`"1"` 这种很常见）会互相拿到对方的响应 ——
 *     那是跨用户的响应泄漏。
 *  ② **请求指纹要参与校验**。同一键配不同 body 说明调用方用错了键。
 *     直接返回首次结果会让调用方以为"我的新请求成功了"，
 *     而实际它根本没被发出。必须报错。
 *  ③ **进行中的请求要能挡住并发的第二个请求**（in-flight 状态）。
 *     否则同一个键的两个并发请求会都打到上游 —— 正是幂等要防的事。
 */

/** 缓存里的一条记录 */
interface IdempotencyEntry {
  /** 请求指纹：键相同但 body 不同要报错，不能静默返回旧结果 */
  fingerprint: string;
  status: 'in_flight' | 'completed' | 'failed';
  /** 完成后的响应（**只在内存里，不落库**） */
  response?: { statusCode: number; body: unknown; contentType: string };
  createdAtMs: number;
  completedAtMs?: number;
}

export interface IdempotencyOptions {
  /** TTL（秒）。PRD 验收用 5 分钟 */
  ttlSeconds: number;
  /** 缓存条目上限，防止被大量不同的键撑爆内存 */
  maxEntries: number;
  now?: () => number;
}

export type IdempotencyOutcome =
  | { kind: 'proceed'; release: (result: { statusCode: number; body: unknown; contentType: string }) => void; fail: () => void }
  | { kind: 'replay'; statusCode: number; body: unknown; contentType: string; ageSeconds: number }
  | { kind: 'in_flight'; retryAfterSeconds: number }
  | { kind: 'key_reused'; message: string };

/**
 * 幂等缓存。
 *
 * 刻意不做成"中间件自动包装"：它需要知道**请求指纹**与**响应内容**，
 * 而这两样只有 handler 里才有。做成中间件会迫使中间件去解析 body
 * 并缓冲响应流 —— 对流式响应是灾难（要先收完才能存）。
 * 所以流式请求**不参与幂等**，见 shouldUseIdempotency。
 */
export class IdempotencyCache {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly opts: IdempotencyOptions;

  constructor(opts: IdempotencyOptions) {
    this.opts = opts;
  }

  get size(): number {
    return this.entries.size;
  }

  /**
   * 进入幂等流程。
   *
   * 三种结果：
   *   proceed   —— 首次请求，调用方继续转发，完成后必须调 release 或 fail
   *   replay    —— 命中已完成记录，直接返回缓存响应
   *   in_flight —— 同键请求正在处理中，让调用方稍后重试
   *   key_reused—— 同键但 body 不同，调用方用错了键
   */
  begin(input: {
    clientKeyPk: string;
    idempotencyKey: string;
    fingerprint: string;
  }): IdempotencyOutcome {
    const nowMs = (this.opts.now ?? Date.now)();
    this.sweep(nowMs);

    const cacheKey = this.cacheKey(input.clientKeyPk, input.idempotencyKey);
    const existing = this.entries.get(cacheKey);

    if (existing) {
      /* ── 请求指纹不同 → 调用方用错了键 ── */
      if (existing.fingerprint !== input.fingerprint) {
        return {
          kind: 'key_reused',
          message:
            'Idempotency-Key was already used with a different request body; use a new key for a new request',
        };
      }

      /* ── 已完成 → 重放 ── */
      if (existing.status === 'completed' && existing.response) {
        return {
          kind: 'replay',
          statusCode: existing.response.statusCode,
          body: existing.response.body,
          contentType: existing.response.contentType,
          ageSeconds: Math.floor((nowMs - existing.createdAtMs) / 1000),
        };
      }

      /* ── 还在处理中 → 让调用方等 ── */
      if (existing.status === 'in_flight') {
        const elapsed = nowMs - existing.createdAtMs;
        const remainingMs = Math.max(1000, this.opts.ttlSeconds * 1000 - elapsed);
        return {
          kind: 'in_flight',
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        };
      }

      /**
       * failed 状态：首次请求失败了。
       *
       * 这里**允许重试**（删掉记录重新走），而不是重放失败结果。
       * 理由：失败通常来自上游瞬时故障，永久锁死这个键会让调用方
       * 即使上游恢复了也无法用同一个键重试 —— 而它多半是自动重试逻辑，
       * 根本不会换键，结果是"重试永远失败"。重放成功结果有意义，
       * 重放失败结果只会把一次故障放大成永久故障。
       */
      this.entries.delete(cacheKey);
    }

    /* ── 首次请求：占位为 in_flight ── */
    const entry: IdempotencyEntry = {
      fingerprint: input.fingerprint,
      status: 'in_flight',
      createdAtMs: nowMs,
    };
    this.entries.set(cacheKey, entry);
    this.enforceMaxEntries();

    const settled = { done: false };
    return {
      kind: 'proceed',
      release: (result) => {
        if (settled.done) return;
        settled.done = true;
        entry.status = 'completed';
        entry.response = result;
        entry.completedAtMs = (this.opts.now ?? Date.now)();
      },
      fail: () => {
        if (settled.done) return;
        settled.done = true;
        // 失败不留记录：允许同键重试（见上面 failed 的注释）
        entry.status = 'failed';
        this.entries.delete(this.cacheKey(input.clientKeyPk, input.idempotencyKey));
      },
    };
  }

  /** 手动清理（测试 / 运维用） */
  clear(): void {
    this.entries.clear();
  }

  /** 缓存键：**必须含客户端 Key**，否则跨客户端会互相命中 */
  private cacheKey(clientKeyPk: string, idempotencyKey: string): string {
    return `${clientKeyPk}:${idempotencyKey}`;
  }

  private sweep(nowMs: number): void {
    const ttlMs = this.opts.ttlSeconds * 1000;
    for (const [k, e] of this.entries) {
      if (nowMs - e.createdAtMs >= ttlMs) this.entries.delete(k);
    }
  }

  /**
   * 超上限时淘汰最老的条目。
   *
   * 必须**淘汰最老的已完成条目**，而不是直接拒绝新请求 ——
   * 拒绝新请求会让"缓存满了"变成一个持续的服务故障。
   * 淘汰最老的只损失一次重放能力，不影响主链路。
   */
  private enforceMaxEntries(): void {
    if (this.entries.size <= this.opts.maxEntries) return;

    let oldestKey: string | null = null;
    let oldestMs = Infinity;
    for (const [k, e] of this.entries) {
      if (e.status === 'in_flight') continue; // 别淘汰正在处理的
      if (e.createdAtMs < oldestMs) {
        oldestMs = e.createdAtMs;
        oldestKey = k;
      }
    }
    if (oldestKey) this.entries.delete(oldestKey);
  }
}

/**
 * 幂等键是否可用。
 *
 * 不满足条件时**静默跳过幂等**而不是报错 —— 因为 Idempotency-Key 是
 * 可选头，调用方不传是完全正常的。但流式请求必须排除：
 * 流式响应要先收完才能缓存，而"先收完再发给客户端"会让流式失去意义
 * （客户端要等到全部生成完才看到第一个字）。
 */
export function shouldUseIdempotency(input: {
  idempotencyKey: string | null;
  isStream: boolean;
}): { use: boolean; reason?: string } {
  if (!input.idempotencyKey) return { use: false, reason: 'no key provided' };
  if (input.isStream) {
    return {
      use: false,
      reason: 'streaming responses are not buffered for idempotent replay',
    };
  }
  /**
   * 键长度上限：超长键可能是攻击（用巨大键撑内存），
   * 也可能是客户端把整段 prompt 当键传了（用错）。
   * 两者都该拒绝而不是接受。
   */
  if (input.idempotencyKey.length > 256) {
    return { use: false, reason: 'Idempotency-Key too long (max 256 chars)' };
  }
  return { use: true };
}

/**
 * 计算请求指纹。
 *
 * 用**规范化后的 body 哈希**，不含 headers 与 query ——
 * 那些不影响语义。规范化要排序键，否则 `{a:1,b:2}` 与 `{b:2,a:1}`
 * 会被当成不同请求（JSON 字段顺序不同但语义相同）。
 *
 * 注意：指纹**不参与日志**，只用于本地比对（避免把正文特征写进库）。
 */
export function fingerprintRequest(body: unknown): string {
  const canonical = canonicalize(body);
  return fnv1a(canonical);
}

/**
 * 稳定序列化：递归排序对象键。
 *
 * 手写而不是用 JSON.stringify 的 replacer，因为 replacer 拿不到
 * "当前键在父对象里的顺序"这个信息，无法保证输出稳定。
 */
function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';

  const t = typeof value;
  if (t === 'number' || t === 'boolean') return String(value);
  if (t === 'string') return JSON.stringify(value);

  if (Array.isArray(value)) {
    // 数组顺序有语义，不能排序
    return `[${value.map(canonicalize).join(',')}]`;
  }

  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
  }

  return 'null';
}

/**
 * FNV-1a 32 位哈希。
 *
 * 刻意不用 crypto：这里只需要"两个 body 是否相同"的快速判据，
 * 不需要密码学强度。用短哈希能让指纹本身不携带正文信息 ——
 * 即使是 SHA-256 的十六进制串，也不该出现在日志里，
 * 但短哈希至少不会让人误以为"可以反推"。
 *
 * 碰撞概率：32 位在几百条缓存条目下极低，且碰撞的后果是
 * "两个不同 body 被视为相同"→ 返回错误的重放结果。为此加一层
 * 长度校验（见下），碰撞时能被发现。
 */
function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  // 带上长度：FNV 本身对长度不敏感，加上能降低"同前缀不同后缀"的碰撞
  return `${h.toString(16)}:${input.length.toString(16)}`;
}
