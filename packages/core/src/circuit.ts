/**
 * 熔断状态机（FR-14）—— 按错误类型分级冻结 + 指数退避。
 *
 * ── 为什么重写：对齐原项目后发现的根本差异 ──
 * 旧实现是「连续失败 5 次 → 熔断 → 固定等 30 秒 → 半开试探」。
 * 这套策略在**不稳定的供应商**上表现很差：
 *
 *   1. 失败 5 次之前，那个 Key 会被**连续打 5 次**。对限流/抽风型上游，
 *      这 5 次全是白打的，而且每次都让用户多等一个超时。
 *   2. 30 秒后自动半开。供应商的抖动周期常常是分钟级（限流窗口、上游重启），
 *      30 秒太短 —— 于是「半开 → 又失败 → 再冻 30 秒」反复循环，
 *      表现为**用户侧"一直在断"**，而日志里全是零散的瞬时错误。
 *
 * 原项目（AIProvider）的做法完全不同，也更能扛：**每失败一次就冻结，
 * 且冻结时长按错误类型分级 + 瞬时错误指数退避**。
 * 关键参数（`services/circuit_breaker.py`）：
 *
 *   _FREEZE_DURATIONS = {
 *     bad_request: 1800s (30min), auth_error: 3600s (1h),
 *     server_error/timeout/network_error/rate_limited: 60s
 *   }
 *   _BACKOFF_SCHEDULE = [60, 120, 240, 480, 480]  // 第 2/3/4/5/6+ 次失败
 *   _CONSECUTIVE_FAILURE_THRESHOLD = 10            // 升级阈值
 *   _ESCALATION_FREEZE_SECONDS = 3600              // 升级后封顶 1h
 *
 * 直观差别：一个正在抽风的 Key，旧策略会被打 5 次然后休息 30 秒；
 * 新策略第 1 次失败就休息 60 秒，第 2 次 120 秒，第 3 次 240 秒……
 * **被打的次数和用户等待时间都大幅下降**。
 *
 * ── 保留自旧实现的两个正确设计 ──
 * 1. `decide()` 是**同步**函数，半开态的「判断+占位」不可被 await 打断，
 *    否则并发请求会全部同时打探测（见下方 tryAcquireProbe 注释）。
 * 2. 非瞬时错误（auth / bad_request）在旧版里**不计数**。新版改为
 *    **计数并按类型给长冻结** —— 这比"完全不计数"更对：
 *    一个 401 的 Key 每次都被尝试一遍，虽然不会熔断，但每次都在浪费一次往返。
 *    给它 1 小时冻结，才是真正省掉无意义的尝试。
 */
import { tryAcquireProbe, type CircuitState } from './circuit-state';

export type CircuitStatus = 'closed' | 'open' | 'half_open';

/**
 * 错误分类。与原项目 `_ERROR_CLASSIFICATION` 对齐，但保留本项目原有的
 * `client` 类（无法归因的错误，不冻结）。
 */
export type ErrorClass = 'transient' | 'auth' | 'bad_request' | 'client';

/** 按错误类型给出的基础冻结时长（毫秒），对齐原项目 `_FREEZE_DURATIONS`。 */
export const FREEZE_DURATIONS: Record<ErrorClass, number> = {
  /** 30 分钟：请求/模型名问题，重试不会好 */
  bad_request: 30 * 60_000,
  /** 1 小时：Key 失效，需要人工处理 */
  auth: 60 * 60_000,
  /** 1 分钟：上游瞬时故障，指数退避的起点 */
  transient: 60_000,
  /** 不冻结：错误无法归因，冻它等于把正常 Key 关掉 */
  client: 0,
};

/**
 * 瞬时错误的指数退避阶梯（毫秒），对齐原项目 `_BACKOFF_SCHEDULE`。
 *
 * 索引含义：`consecutiveFailures - 2`。
 * 即第 1 次失败用 `FREEZE_DURATIONS.transient`（60s），
 * 第 2 次用 schedule[0]（60s）、第 3 次 [1]（120s）…… 第 6+ 次封顶 480s。
 *
 * 为什么第 2 次也是 60s 而不是翻倍到 120s：第 1、2 次失败往往只是
 * 瞬时抖动，两次都用 1 分钟足够覆盖；从第 3 次起才认为"这是持续故障"。
 */
export const BACKOFF_SCHEDULE_MS: readonly number[] = [60_000, 120_000, 240_000, 480_000, 480_000];

/** 连续失败达到该次数后升级为长冻结，对齐原项目 `_CONSECUTIVE_FAILURE_THRESHOLD`。 */
export const DEFAULT_FAILURE_THRESHOLD = 10;

/** 升级后的冻结封顶（毫秒），对齐原项目 `_ESCALATION_FREEZE_SECONDS`。 */
export const ESCALATION_FREEZE_MS = 60 * 60_000;

export interface CircuitPolicy {
  /**
   * 是否启用熔断。按供应商配置，默认开启。
   *
   * 关闭时 `decide()` 一律放行、`recordFailure()` 不冻结，等价于这个账户
   * 退出熔断保护。用于「上游抽风但还能用、宁可多试几次」的场景。
   * 注意关闭时已有的冻结条目会被清掉，避免重新开启后残留旧状态。
   */
  enabled: boolean;
  /**
   * 连续失败多少次后升级为长冻结。
   *
   * 注意这里**不是**「失败多少次才熔断」—— 熔断从第 1 次失败就开始了，
   * 这个阈值只决定「退避时长是否升到 1 小时」。语义变化是本次改造的核心。
   */
  failureThreshold: number;
  /** 各错误类型的基础冻结时长 */
  freezeDurations: Record<ErrorClass, number>;
  /** 瞬时错误的退避阶梯 */
  backoffScheduleMs: readonly number[];
  /** 升级后的封顶 */
  escalationFreezeMs: number;
  /** Half-Open 探测成功后连续多少次成功才回 Closed */
  successThreshold: number;
}

export const DEFAULT_CIRCUIT_POLICY: CircuitPolicy = {
  enabled: true,
  failureThreshold: DEFAULT_FAILURE_THRESHOLD,
  freezeDurations: FREEZE_DURATIONS,
  backoffScheduleMs: BACKOFF_SCHEDULE_MS,
  escalationFreezeMs: ESCALATION_FREEZE_MS,
  successThreshold: 1,
};

/**
 * 管理面配置的熔断策略（秒制）。
 *
 * ── 为什么只暴露这五个参数，而不是整个 CircuitPolicy ──
 * 完整策略还包含四类错误各自的冻结时长与 5 档退避阶梯。把它们全暴露给
 * 使用者，等于要求使用者理解「auth 与 bad_request 分别冻多久」「第 3 次
 * 失败该退避多少秒」—— 配错了比不配更糟，而且排查时没人记得自己改过哪档。
 * 这里只留真正会被调优的五个旋钮，其余保持全局设计值。
 */
export interface CircuitPolicyConfig {
  enabled: boolean;
  /** 瞬时故障的首次冻结秒数；退避阶梯按它等比放大 */
  transientFreezeSeconds: number;
  /** 连续失败达到该次数后升级为长冻结 */
  failureThreshold: number;
  /** 升级后的冻结秒数（封顶） */
  escalationFreezeSeconds: number;
  /** 半开探测成功后连续多少次成功才回 Closed */
  successThreshold: number;
}

export const DEFAULT_CIRCUIT_CONFIG: CircuitPolicyConfig = {
  enabled: DEFAULT_CIRCUIT_POLICY.enabled,
  transientFreezeSeconds: FREEZE_DURATIONS.transient / 1000,
  failureThreshold: DEFAULT_FAILURE_THRESHOLD,
  escalationFreezeSeconds: ESCALATION_FREEZE_MS / 1000,
  successThreshold: DEFAULT_CIRCUIT_POLICY.successThreshold,
};

/**
 * 把管理面的秒制配置展开成运行时策略。
 *
 * ── 退避阶梯为什么按 base 等比生成 ──
 * 全局默认阶梯 `[60, 120, 240, 480, 480]` 是按 base=60s 给的。
 * 如果只改 base 却沿用这套固定阶梯，把 base 调到 300s 的使用者会发现
 * 第 2 次失败只冻 60s —— 比第 1 次还短，完全违背"指数退避"。
 * 所以按 `base × [1,2,4,8,8]` 重新生成，base=60s 时结果与默认值一致。
 *
 * 末档还要与升级封顶取 min：配了「升级后冻 120s」就不该在第 6 次
 * 失败后冻 8 小时。
 */
export function circuitPolicyFromConfig(config: CircuitPolicyConfig): CircuitPolicy {
  const base = config.transientFreezeSeconds * 1000;
  const cap = config.escalationFreezeSeconds * 1000;
  const schedule = [1, 2, 4, 8, 8].map((m) => Math.min(base * m, cap));
  return {
    enabled: config.enabled,
    failureThreshold: config.failureThreshold,
    freezeDurations: { ...FREEZE_DURATIONS, transient: base },
    backoffScheduleMs: schedule,
    escalationFreezeMs: cap,
    successThreshold: config.successThreshold,
  };
}

/**
 * 错误分级。
 *
 * 分级的目的是**让冻结时长匹配错误的可恢复性**：
 * 一个 401 重试一万次也还是 401，冻 1 小时是省时间；
 * 一个 503 可能一秒后就恢复，冻 1 分钟足够。
 *
 * 旧版只区分「瞬时 / 非瞬时」，非瞬时完全不计数 —— 结果是
 * 一个配错 Key 的账户每次请求都被尝试一遍，默默浪费往返。
 */
export function classifyError(kind: string, statusCode?: number): ErrorClass {
  if (kind === 'timeout' || kind === 'network') return 'transient';
  if (kind === 'too_large') return 'transient';

  const status = statusCode ?? 0;
  // 401 / 403：凭据问题
  if (status === 401 || status === 403) return 'auth';
  /**
   * 408 是「请求超时」，属于瞬时错误，必须和 429/5xx 同样对待。
   *
   * 这一条一开始写漏了：只用 `status !== 408` 把它从 bad_request 里排除，
   * 却没有相应的正向分支，于是它落到兜底的 'client' —— 既不重试也不熔断，
   * 表现为"偶发超时被当成客户端错误直接返回"。
   */
  if (status === 408) return 'transient';
  // 400 / 404 / 405 / 422：请求或模型名问题
  if (status >= 400 && status < 500 && status !== 429) return 'bad_request';
  // 429 与 5xx：上游压力/故障，属于瞬时
  if (status === 429 || status >= 500) return 'transient';
  if (kind === 'rate_limited' || kind === 'http_5xx') return 'transient';
  return 'client';
}

/**
 * 计算第 N 次连续失败应冻结多久。
 *
 * 纯函数，便于穷尽单测 —— 这段逻辑错了不会报错，只会让"断"变得更频繁，
 * 是必须逐条锁住的类型。
 */
export function freezeMsFor(
  errorClass: ErrorClass,
  consecutiveFailures: number,
  policy: CircuitPolicy = DEFAULT_CIRCUIT_POLICY,
): number {
  const base = policy.freezeDurations[errorClass];
  if (engine_isPermanent(errorClass)) return base;
  if (base === 0) return 0;
  /**
   * 升级阈值：连续失败达标后直接跳到封顶冻结，不再逐档退避。
   *
   * 这个阈值原先只在类型里声明、从未参与计算 —— 于是"配了 threshold=3"
   * 完全不生效，是个骗人的旋钮。放在退避阶梯之前判断，语义才与字段名一致。
   */
  if (consecutiveFailures >= policy.failureThreshold) return policy.escalationFreezeMs;
  if (consecutiveFailures <= 1) return base;

  const idx = consecutiveFailures - 2;
  const schedule = policy.backoffScheduleMs;
  if (idx < schedule.length) return schedule[idx]!;

  // 超出显式阶梯：从最后一档继续翻倍，但不超过升级封顶
  const last = schedule[schedule.length - 1] ?? base;
  const extra = idx - schedule.length + 1;
  return Math.min(last * 2 ** extra, policy.escalationFreezeMs);
}

/** 永久性错误（重试无意义）不参与指数退避 */
function engine_isPermanent(errorClass: ErrorClass): boolean {
  return errorClass === 'auth' || errorClass === 'bad_request';
}

interface Entry {
  status: CircuitStatus;
  /** 连续失败次数（成功后清零） */
  failures: number;
  successes: number;
  /** 冻结到什么时候（毫秒时间戳）；null 表示不在冻结中 */
  frozenUntil: number | null;
  /** 本次冻结从什么时候开始（毫秒时间戳） */
  frozenAt: number | null;
  /** 最近一次失败的错误类型，用于决定冻结时长 */
  lastErrorClass: ErrorClass;
  /** 最近一次失败的原始错误 kind（如 http_5xx / timeout / rate_limited） */
  lastErrorKind: string | null;
  /** 最近一次失败的上游 HTTP 状态码；网络/超时类为 null */
  lastStatusCode: number | null;
  /** 最近一次失败发生时间（毫秒时间戳） */
  lastFailedAt: number | null;
  probeInFlight: boolean;
}

/** 失败详情：可选的原始错误归因，仅用于可观测性，不参与冻结决策 */
export interface CircuitFailureDetail {
  kind?: string;
  statusCode?: number;
}

/** listOpen 的条目：带上可观测字段，管理面才能解释"为什么被冻" */
export interface CircuitOpenEntry {
  key: string;
  status: CircuitStatus;
  failures: number;
  retryAfterMs: number;
  lastErrorClass: ErrorClass;
  lastErrorKind: string | null;
  lastStatusCode: number | null;
  frozenAt: number | null;
  lastFailedAt: number | null;
}

function keyOf(keyPk: string, model: string): string {
  return `${keyPk}::${model}`;
}

export interface CircuitDecision {
  allow: boolean;
  reason?: 'circuit_open' | 'probe_in_flight';
  status: CircuitStatus;
  /** 还要等多久（毫秒），便于调用方说清"何时可重试" */
  retryAfterMs?: number;
}

/**
 * 熔断器。
 *
 * 用普通对象 + Map 而非 class：状态机的核心是「转移规则」，
 * 不需要继承与多态；一个明确的 map 让所有转移点集中在一处，
 * 比分散在类的各个方法里更容易核对是否正确。
 */
/**
 * 按 keyPk 解析策略的回调。返回 undefined 表示"该 Key 没有专属配置"，
 * 回退到创建熔断器时传入的默认策略。
 *
 * 必须是同步函数：`decide()` 的半开探测闸门依赖"判断与置位之间无 await"。
 * 因此策略由调用方预先加载成内存快照，这里不做任何 IO。
 */
export type CircuitPolicyResolver = (keyPk: string) => CircuitPolicy | undefined;

export function createCircuitBreaker(policy: CircuitPolicy = DEFAULT_CIRCUIT_POLICY) {
  const entries = new Map<string, Entry>();
  const now = () => Date.now();
  let resolvePolicy: CircuitPolicyResolver = () => undefined;

  /** 清空单个条目的冻结状态（禁用熔断时用） */
  function clearEntry(e: Entry): void {
    e.status = 'closed';
    e.failures = 0;
    e.successes = 0;
    e.frozenUntil = null;
    e.frozenAt = null;
    e.probeInFlight = false;
  }

  function entryOf(keyPk: string, model: string): Entry {
    const k = keyOf(keyPk, model);
    let e = entries.get(k);
    if (!e) {
      e = {
        status: 'closed',
        failures: 0,
        successes: 0,
        frozenUntil: null,
        frozenAt: null,
        lastErrorClass: 'transient',
        lastErrorKind: null,
        lastStatusCode: null,
        lastFailedAt: null,
        probeInFlight: false,
      };
      entries.set(k, e);
    }
    return e;
  }

  /** 惰性转移：冻结到期自动视为 Half-Open，避免额外的定时器 */
  function refresh(e: Entry): void {
    if (e.status === 'open' && e.frozenUntil !== null && now() >= e.frozenUntil) {
      e.status = 'half_open';
      e.probeInFlight = false;
      e.successes = 0;
    }
  }

  return {
    /**
     * 判断是否允许本次投递。
     *
     * **同步函数**，不是 async —— 这是刻意的。见文件顶部说明与
     * `tryAcquireProbe` 的注释：若判断与置位之间夹了 await，
     * 并发请求会全部放行探测，半开态的意义就没了。
     */
    decide(keyPk: string, model: string): CircuitDecision {
      const p = resolvePolicy(keyPk) ?? policy;
      const e = entryOf(keyPk, model);
      /**
       * 禁用熔断必须在这里就短路 —— 不能只在 recordFailure 里不冻结：
       * 若账户是在冻结期间改成禁用的，decide 仍会按旧状态拒绝请求，
       * 表现为"已经关掉熔断了却还是 503"。
       * 顺手清掉旧冻结条目，避免以后重新启用时残留旧状态。
       */
      if (!p.enabled) {
        clearEntry(e);
        return { allow: true, status: 'closed' };
      }
      refresh(e);

      if (e.status === 'closed') return { allow: true, status: 'closed' };

      if (e.status === 'open') {
        const wait = e.frozenUntil === null ? 0 : Math.max(0, e.frozenUntil - now());
        return { allow: false, reason: 'circuit_open', status: 'open', retryAfterMs: wait };
      }

      // half_open：只有抢到探测权的那一个请求被放行
      const state: CircuitState = {
        state: e.status,
        probeInFlight: e.probeInFlight,
        openedAtUtc: e.frozenUntil === null ? null : new Date(e.frozenUntil),
      };
      // tryAcquireProbe 是 core 提供的**同步**闸门：判断与置位在同一个同步块内
      const got = tryAcquireProbe(state);
      e.probeInFlight = state.probeInFlight;
      if (!got) return { allow: false, reason: 'probe_in_flight', status: 'half_open' };
      return { allow: true, status: 'half_open' };
    },

    /**
     * 成功。
     *
     * 三种状态都要正确处理，其中 **`open` 态下的成功最容易被漏**：
     * 请求 A 失败触发熔断后，请求 B 可能已经在途（熔断前就发出去了），
     * 而 B 成功返回 —— 这**证明上游是好的**。
     *
     * 若此时不清 open，会出现一个荒谬的状态：熔断器因为一次瞬时失败
     * 把候选关 60 秒，而在这 60 秒里它明明成功返回过。
     * 用户感受就是"明明能用却告诉我不可用"。
     *
     * 所以 `open` 态收到成功直接回 closed：成功是比失败更新的事实。
     */
    recordSuccess(keyPk: string, model: string): void {
      const p = resolvePolicy(keyPk) ?? policy;
      const e = entryOf(keyPk, model);
      refresh(e);
      if (!p.enabled) return;

      if (e.status === 'open') {
        // 熔断前发出的在途请求成功了 → 上游其实是好的，立即恢复
        e.status = 'closed';
        e.failures = 0;
        e.successes = 0;
        e.frozenUntil = null;
        e.frozenAt = null;
        e.probeInFlight = false;
        return;
      }

      if (e.status === 'half_open') {
        e.successes += 1;
        e.probeInFlight = false;
        if (e.successes >= p.successThreshold) {
          e.status = 'closed';
          e.failures = 0;
          e.successes = 0;
          e.frozenUntil = null;
          e.frozenAt = null;
        }
        return;
      }
      e.failures = 0;
    },

    /**
     * 失败：**立即冻结**（这是与原项目对齐的核心改动）。
     *
     * 旧实现要攒够 5 次才冻结，意味着一个正在抽风的 Key 会被连打 5 次。
     * 新实现第 1 次失败就冻结 60 秒 —— 那 4 次无意义的等待被省掉了。
     *
     * 非瞬时错误（auth / bad_request）同样冻结，但时长按类型给
     * （1 小时 / 30 分钟），因为它们**重试也不会好**。
     */
    recordFailure(
      keyPk: string,
      model: string,
      errorClass: ErrorClass,
      detail: CircuitFailureDetail = {},
    ): void {
      const p = resolvePolicy(keyPk) ?? policy;
      const e = entryOf(keyPk, model);
      refresh(e);
      /** 账户级关闭熔断后，失败不再计数也不冻结 */
      if (!p.enabled) return;

      // 无法归因的错误不冻结，否则会把正常 Key 误关
      const freeze = p.freezeDurations[errorClass];
      if (freeze === 0 && errorClass === 'client') return;

      const at = now();
      /** 半开探测失败与新失败走同一套置位，差别只在探测权的释放 */
      const applyFailure = (): void => {
        e.lastErrorClass = errorClass;
        e.lastErrorKind = detail.kind ?? null;
        e.lastStatusCode = detail.statusCode ?? null;
        e.lastFailedAt = at;
        e.failures += 1;
        e.frozenAt = at;
        e.status = 'open';
        e.frozenUntil = at + freezeMsFor(errorClass, e.failures, p);
      };

      if (e.status === 'half_open') {
        e.probeInFlight = false;
        applyFailure();
        return;
      }
      applyFailure();
    },

    /** 供测试与调试观察状态，不参与决策 */
    snapshot(keyPk: string, model: string): {
      status: CircuitStatus;
      failures: number;
      frozenForMs: number | null;
    } {
      const e = entryOf(keyPk, model);
      refresh(e);
      return {
        status: e.status,
        failures: e.failures,
        frozenForMs: e.frozenUntil === null ? null : Math.max(0, e.frozenUntil - now()),
      };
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

    /**
     * 注入账户级策略解析器。
     *
     * 由 app 装配层在启动时用数据库快照设置；管理面改完策略后刷新同一份
     * 快照即可生效，不需要重建 breaker（重建会丢掉所有正在冻结的状态）。
     * 传 undefined 恢复"全部用默认策略"。
     */
    setPolicyResolver(resolver: CircuitPolicyResolver | undefined): void {
      resolvePolicy = resolver ?? (() => undefined);
    },

    /** 查询某 Key 当前生效的策略，供管理面回显 */
    policyFor(keyPk: string): CircuitPolicy {
      return resolvePolicy(keyPk) ?? policy;
    },

    size(): number {
      return entries.size;
    },

    /** 全部处于 open / half_open 的条目，供管理面展示"哪些 Key 被冻了、为什么" */
    listOpen(): CircuitOpenEntry[] {
      const out: CircuitOpenEntry[] = [];
      for (const [k, e] of entries) {
        refresh(e);
        if (e.status === 'closed') continue;
        out.push({
          key: k,
          status: e.status,
          failures: e.failures,
          retryAfterMs: e.frozenUntil === null ? 0 : Math.max(0, e.frozenUntil - now()),
          lastErrorClass: e.lastErrorClass,
          lastErrorKind: e.lastErrorKind,
          lastStatusCode: e.lastStatusCode,
          frozenAt: e.frozenAt,
          lastFailedAt: e.lastFailedAt,
        });
      }
      return out;
    },
  };
}

export type CircuitBreaker = ReturnType<typeof createCircuitBreaker>;
