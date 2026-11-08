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

  for (const c of input.candidates) {
    const skip = input.skipReason?.(c) ?? null;
    if (skip) {
      failures.push({
        keyPk: c.keyPk,
        accountName: c.accountName,
        realModel: c.realModel,
        kind: 'skipped',
        reason: skip,
      });
      fallbackCount += 1;
      continue;
    }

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
