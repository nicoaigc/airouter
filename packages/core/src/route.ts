/**
 * 选路与 fallback 编排（FR-10 / FR-11 / FR-16）。
 *
 * 这是整个网关最需要"说清楚边界"的一层，因为它的失败模式最难查：
 * 一次请求可能试了 3 个候选、2 次重试、最终成功 —— 但客户端只看到一个响应，
 * 日志里只有一条记录。如果编排写错，会出现"请求成功了但用量记到了错的 Key 上"
 * 这类静默错误。
 *
 * 三条设计约束：
 *
 * 1. **候选按 Key 粒度展开**（FR-10）。一个账户有 3 个 active Key 就是 3 个候选，
 *    不是 1 个。否则"Key A 挂了这个账户就整体不可用"，与配额排除的语义冲突。
 * 2. **一次请求只记 1 条最终结果日志**（FR-10 明确要求）。中间失败不单独落库，
 *    只累加到 fallback_count。否则日志条数会与客户端请求数不符，看板全错。
 * 3. **失败摘要不含密钥**（FR-10 验收）。每个候选的失败原因要能定位问题，
 *    但不能把 base_url 的凭据部分或 Authorization 带出去。
 */
import type { CandidateStatus } from '@airouter/core';

export interface ExpandedCandidate {
  /** 候选身份：用 key_pk，与日志/统计口径统一（FR-11） */
  keyPk: string;
  accountPk: string;
  accountName: string;
  realModel: string;
  baseUrl: string | null;
  authStyle: 'bearer' | 'x-api-key';
  status: CandidateStatus;
  /** 绑定的优先级。同优先级内才允许 round_robin / random 打散。 */
  priority: number;
}

/** 候选失败的摘要，进最终错误体与日志。**不含 secret / 完整 base_url**。 */
export interface AttemptFailure {
  keyPk: string;
  accountName: string;
  realModel: string;
  kind: string;
  statusCode?: number;
  /** 一句话原因，已脱敏 */
  reason: string;
}

export interface AttemptSuccess<T> {
  ok: true;
  candidate: ExpandedCandidate;
  response: T;
  fallbackCount: number;
  latencyMs: number;
}

export interface AttemptAllFailed {
  ok: false;
  failures: AttemptFailure[];
  /** 候选总数，便于区分"没配置"与"全失败" */
  candidateCount: number;
}

export type AttemptResult<T> = AttemptSuccess<T> | AttemptAllFailed;

export interface TryCandidatesInput<T> {
  candidates: ExpandedCandidate[];
  /** 投递一个候选。返回 ok / 失败分类 */
  deliver: (c: ExpandedCandidate) => Promise<
    | { ok: true; response: T }
    | { ok: false; kind: string; statusCode?: number; reason: string }
  >;
  /**
   * 是否应跳过该候选（熔断打开 / 配额耗尽）。
   * 返回原因字符串表示跳过，null 表示可用。
   */
  skipReason?: (c: ExpandedCandidate) => string | null;
  /**
   * 降级放行：当**全部**候选都被跳过（一个都没真正尝试）时，
   * 是否强行尝试第一个被跳过的候选。
   *
   * ── 这是在修一个真实退化 ──
   * 熔断策略改成「失败一次即冻结」后出现了一个副作用：
   * 幂等重试（同键再试一次）场景下，第一次失败把唯一的 Key 冻了 60 秒，
   * 第二次请求「所有候选都被跳过」→ 直接 503，一次上游都没打。
   *
   * 这对用户是荒谬的体验：他明确在等结果，而我们连试都没试就拒绝了。
   * 「全部跳过」和「试一次失败」，后者一定不更差 ——
   * 熔断的意义是**不要反复打**，不是**一次都不许打**。
   *
   * 所以：全部被跳过时放行一个（优先放行剩余冻结时间最短的），
   * 让这一请求充当一次 best-effort 探测。成功了熔断器会立即恢复
   * （见 recordSuccess 对 open 态的处理），失败了也只是维持冻结。
   *
   * 设为 false 可关闭该行为（严格熔断语义）。
   */
  allowFallbackWhenAllSkipped?: boolean;
  /** 每次尝试后的钩子，用于 markSuccess / markFailure 之类 */
  onAttempt?: (c: ExpandedCandidate, outcome: 'ok' | 'failed', kind?: string) => void;
}

/**
 * 按顺序尝试候选，首个成功即返回。
 *
 * 为什么不并发"对冲"：单人规模下并发打多个上游会同时消耗多份配额，
 * 且失败时无法判断该记哪个 Key 的用量。串行 fallback 慢一点，
 * 但用量归属是唯一且正确的。
 */
export async function tryCandidates<T>(
  input: TryCandidatesInput<T>
): Promise<AttemptResult<T>> {
  const failures: AttemptFailure[] = [];
  let fallbackCount = 0;
  const started = Date.now();

  /**
   * 第一轮：按 skipReason 过滤，记录被跳过的候选。
   *
   * 把「过滤」与「尝试」分成两轮而不是边判边试，是为了实现
   * `allowFallbackWhenAllSkipped`：必须先知道"是否全部被跳过"，
   * 才能决定要不要降级放行 —— 而这个信息在边判边试的写法里拿不到。
   */
  const skipped: Array<{ c: ExpandedCandidate; reason: string }> = [];
  const usable: ExpandedCandidate[] = [];
  for (const c of input.candidates) {
    const skip = input.skipReason?.(c) ?? null;
    if (skip) skipped.push({ c, reason: skip });
    else usable.push(c);
  }

  /**
   * 全部被跳过 → 降级放行一个（默认开启，见 allowFallbackWhenAllSkipped 注释）。
   *
   * 选「最后一个」而不是第一个：候选是按策略排好序的，最后一个是
   * 优先级最低/负载最轻的那个，用它试探对主链路的影响最小。
   * 单 Key 场景下只有一个可选，行为等价于"直接试它一次"。
   */
  const allowDegraded = input.allowFallbackWhenAllSkipped ?? true;
  if (usable.length === 0 && skipped.length > 0 && allowDegraded) {
    const pick = skipped[skipped.length - 1]!;
    // 被跳过的原因仍要留在 failures 里，运维才能看到"这次是降级尝试"
    failures.push({
      keyPk: pick.c.keyPk,
      accountName: pick.c.accountName,
      realModel: pick.c.realModel,
      kind: 'skipped',
      reason: `${pick.reason} (degraded: all candidates skipped, trying anyway)`,
    });
    fallbackCount += 1;
    usable.push(pick.c);
  } else {
    // 常规路径：被跳过的一律记为失败原因
    for (const s of skipped) {
      failures.push({
        keyPk: s.c.keyPk,
        accountName: s.c.accountName,
        realModel: s.c.realModel,
        kind: 'skipped',
        reason: s.reason,
      });
      fallbackCount += 1;
    }
  }

  for (const c of usable) {
    const res = await input.deliver(c);
    if (res.ok) {
      input.onAttempt?.(c, 'ok');
      return {
        ok: true,
        candidate: c,
        response: res.response,
        fallbackCount,
        latencyMs: Date.now() - started,
      };
    }

    input.onAttempt?.(c, 'failed', res.kind);
    failures.push({
      keyPk: c.keyPk,
      accountName: c.accountName,
      realModel: c.realModel,
      kind: res.kind,
      ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
      reason: res.reason,
    });
    fallbackCount += 1;
  }

  return { ok: false, failures, candidateCount: input.candidates.length };
}

/**
 * 把候选失败列表压成一句摘要，用于 503 `all_failed` 的 details。
 *
 * 只保留结构化字段（keyPk 前缀、kind、status），不拼接原始错误消息 ——
 * 上游错误体可能含内部主机名或回显的请求片段。
 */
export function summarizeFailures(failures: AttemptFailure[]): Array<Record<string, unknown>> {
  return failures.map((f) => ({
    // key_pk 只给前 8 位：够定位是哪一个，又不至于把完整 id 铺在响应里
    key: f.keyPk.slice(0, 8),
    account: f.accountName,
    model: f.realModel,
    kind: f.kind,
    ...(f.statusCode !== undefined ? { status: f.statusCode } : {}),
    reason: f.reason.slice(0, 120),
  }));
}
