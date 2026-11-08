/**
 * 熔断状态机（FR-14）。
 *
 * `Closed → Open → Half-Open → Closed`，按 `(key_pk, real_model)` 维度。
 *
 * **最关键的一行代码是 tryAcquireProbe 的同步性。** 对「判断与置位之间不得夹 await」
 * 的完整解释见下：如果写成 `if (state === half_open) { await something; state.probeInFlight = true }`，
 * 那么 10 个并发请求会全部通过判断、全部置位、全部把探测打出去 ——
 * 半开态的存在意义（只放 1 个探测来试探上游是否恢复）就完全失效，
 * 而且失效方式是静默的：功能看起来正常，只是恢复瞬间会对上游发起 10 倍流量。
 *
 * 本文件是纯内存状态机，不碰数据库。理由：熔断状态是**进程内可丢弃**的短期决策，
 * 落库会引入写放大（每次失败都写一次）与多实例一致性问题，而当前是单实例。
 * 进程重启后状态清零是可接受的降级 —— 比"数据库里躺着一堆过期的 open 状态"更好。
 */
import { tryAcquireProbe, type CircuitState } from './circuit-state';

export type CircuitStatus = 'closed' | 'open' | 'half_open';

export interface CircuitPolicy {
  /** 连续失败多少次进入 Open */
  failureThreshold: number;
  /** Open 保持多久后转 Half-Open（毫秒） */
  openDurationMs: number;
  /** Half-Open 下探测成功后连续多少次成功才回 Closed */
  successThreshold: number;
}

export const DEFAULT_CIRCUIT_POLICY: CircuitPolicy = {
  failureThreshold: 5,
  openDurationMs: 30_000,
  successThreshold: 1,
};

/**
 * 错误分级（FR-14：bad_request / auth_error / 瞬时错误分级冻结）。
 *
 * 分级的目的不是分类好看，而是**避免熔断把正常配置错误当成上游故障**：
 * 一个 401 是「Key 配错了」，不是「上游挂了」。如果 401 也计入熔断，
 * 那么一个配错 Key 的账户会被熔断保护起来，运维看到的却是"上游不稳定"，
 * 查半天才发现是密钥问题。因此只有瞬时错误才计数。
 */
export type ErrorClass = 'transient' | 'auth' | 'bad_request' | 'client';

export function classifyError(kind: string, statusCode?: number): ErrorClass {
  if (kind === 'timeout' || kind === 'network') return 'transient';
  if (kind === 'too_large') return 'transient';

  const status = statusCode ?? 0;
  // 401 / 403：凭据问题，重试与熔断都无意义，应直接把问题暴露给配置者
  if (status === 401 || status === 403) return 'auth';
  /**
   * 408 是「请求超时」，属于瞬时错误，必须和 429/5xx 同样对待。
   *
   * 这一条一开始写漏了：只用 `status !== 408` 把它从 bad_request 里排除，
   * 却没有相应的正向分支，于是它落到兜底的 'client' —— 既不重试也不熔断，
   * 表现为"偶发超时被当成客户端错误直接返回"。
   */
  if (status === 408) return 'transient';
  // 400 / 404 / 422：请求或模型名问题，是调用方或配置错误
  if (status >= 400 && status < 500 && status !== 429) return 'bad_request';
  // 429 与 5xx：上游压力/故障，属于瞬时
  if (status === 429 || status >= 500) return 'transient';
  if (kind === 'rate_limited' || kind === 'http_5xx') return 'transient';
  return 'client';
}

interface Entry {
  status: CircuitStatus;
  failures: number;
  successes: number;
  openedAt: number | null;
  probeInFlight: boolean;
}

function keyOf(keyPk: string, model: string): string {
  return `${keyPk}::${model}`;
}

export interface CircuitDecision {
  allow: boolean;
  reason?: 'circuit_open' | 'probe_in_flight';
  status: CircuitStatus;
}

/**
 * 熔断器。
 *
 * 用普通对象 + Map 而非 class：状态机的核心是「转移规则」，
 * 不需要继承与多态；一个明确的 map 让所有转移点集中在一处，
 * 比分散在类的各个方法里更容易核对是否正确。
 */
export function createCircuitBreaker(policy: CircuitPolicy = DEFAULT_CIRCUIT_POLICY) {
  const entries = new Map<string, Entry>();
  const now = () => Date.now();

  function entryOf(keyPk: string, model: string): Entry {
    const k = keyOf(keyPk, model);
    let e = entries.get(k);
    if (!e) {
      e = { status: 'closed', failures: 0, successes: 0, openedAt: null, probeInFlight: false };
      entries.set(k, e);
    }
    return e;
  }

  /** 惰性转移：Open 到时间自动视为 Half-Open，避免额外的定时器 */
  function refresh(e: Entry): void {
    if (e.status === 'open' && e.openedAt !== null && now() - e.openedAt >= policy.openDurationMs) {
      e.status = 'half_open';
      e.probeInFlight = false;
      e.successes = 0;
    }
  }

  return {
    /**
     * 判断是否允许本次投递。
     *
     * **同步函数**，不是 async —— 这是刻意的。见文件顶部关于探测闸门的说明。
     */
    decide(keyPk: string, model: string): CircuitDecision {
      const e = entryOf(keyPk, model);
      refresh(e);

      if (e.status === 'closed') return { allow: true, status: 'closed' };

      if (e.status === 'open') {
        return { allow: false, reason: 'circuit_open', status: 'open' };
      }

      // half_open：只有抢到探测权的那一个请求被放行
      const state: CircuitState = {
        state: e.status,
        probeInFlight: e.probeInFlight,
        openedAtUtc: e.openedAt === null ? null : new Date(e.openedAt),
      };
      // tryAcquireProbe 是 core 提供的**同步**闸门：判断与置位在同一个同步块内
      const got = tryAcquireProbe(state);
      e.probeInFlight = state.probeInFlight;
      if (!got) return { allow: false, reason: 'probe_in_flight', status: 'half_open' };
      return { allow: true, status: 'half_open' };
    },

    /** 成功：Half-Open 下探测成功即回 Closed；Closed 下清零失败计数 */
    recordSuccess(keyPk: string, model: string): void {
      const e = entryOf(keyPk, model);
      refresh(e);
      if (e.status === 'half_open') {
        e.successes += 1;
        e.probeInFlight = false;
        if (e.successes >= policy.successThreshold) {
          e.status = 'closed';
          e.failures = 0;
          e.successes = 0;
          e.openedAt = null;
        }
        return;
      }
      e.failures = 0;
    },

    /**
     * 失败：只有瞬时错误才累计。
     *
     * 非瞬时错误（auth / bad_request）**同时把探测权还回去** ——
     * 否则 Half-Open 下的探测一旦因 401 失败，probeInFlight 永远为 true，
     * 这个候选就再也不会被探测，等于被永久熔断且没有出口。
     */
    recordFailure(keyPk: string, model: string, errorClass: ErrorClass): void {
      const e = entryOf(keyPk, model);
      refresh(e);

      if (e.status === 'half_open') {
        // 探测失败：立刻回到 Open，重新计时
        e.probeInFlight = false;
        if (errorClass === 'transient') {
          e.status = 'open';
          e.openedAt = now();
          e.failures = policy.failureThreshold;
        }
        return;
      }

      if (errorClass !== 'transient') return;

      e.failures += 1;
      if (e.failures >= policy.failureThreshold) {
        e.status = 'open';
        e.openedAt = now();
      }
    },

    /** 供测试与调试观察状态，不参与决策 */
    snapshot(keyPk: string, model: string): { status: CircuitStatus; failures: number } {
      const e = entryOf(keyPk, model);
      refresh(e);
      return { status: e.status, failures: e.failures };
    },

    /** 管理面"重置熔断"用；也是测试隔离的手段 */
    reset(keyPk?: string, model?: string): void {
      if (keyPk === undefined) {
        entries.clear();
        return;
      }
      if (model === undefined) {
        for (const k of [...entries.keys()]) {
          if (k.startsWith(`${keyPk}::`)) entries.delete(k);
        }
        return;
      }
      entries.delete(keyOf(keyPk, model));
    },

    size(): number {
      return entries.size;
    },
  };
}

export type CircuitBreaker = ReturnType<typeof createCircuitBreaker>;
