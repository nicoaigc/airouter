/**
 * 熔断状态类型（从 client.ts 外置，避免贴着 800 行门禁）。
 *
 * 字段与后端 `GET /api/v1/admin/circuits` 一一对应。后端把内部标识
 * `keyPk::model` 拆成两个字段再返回，所以这里没有复合 key 字段。
 */
/**
 * 账户级熔断策略（秒制），与后端 contracts 的 accountCircuitPolicy 对齐。
 *
 * 用 `null` 表示该账户没配策略、走全局默认；表单里用「使用全局默认」开关
 * 表达这个状态，避免把默认值写进库后失去"跟随全局调整"的能力。
 */
export interface AccountCircuitPolicy {
  enabled: boolean;
  transientFreezeSeconds: number;
  failureThreshold: number;
  escalationFreezeSeconds: number;
  successThreshold: number;
}

/** 熔断条目上回显的当前生效策略 */
export type EffectiveCircuitPolicy = AccountCircuitPolicy;

export interface CircuitRow {
  /** 上游 Key 主键。前端用它调 reset 时按 Key 解冻 */
  keyPk: string;
  /** 真实上游模型名（后端返回的是 `realModel`，不是别名） */
  model: string;
  /** 供应商账户名；旧记录或无库环境下可能为 null */
  accountName: string | null;
  /** 供应商类型（openai_compatible / plugin:xxx 等） */
  providerType: string | null;
  /** 冻结态：open = 完全跳过；half_open = 探测中 */
  status: 'open' | 'half_open' | string;
  /** 连续失败次数 —— 判断"是该查上游还是等自动恢复"的关键依据 */
  consecutiveFailures: number;
  /** 距离自动恢复还有多少秒（0 = 可立即探测） */
  retryAfterSeconds: number;
  /** 冻结决策分类 */
  lastErrorClass: 'transient' | 'auth' | 'bad_request' | 'client' | string;
  /** 原始错误类型：http_5xx / timeout / rate_limited / empty_stream ... */
  lastErrorKind: string | null;
  /** 上游 HTTP 状态码：402=无积分、401=凭据失效、429=限流、5xx=上游故障 */
  lastStatusCode: number | null;
  /** 本次冻结开始时间（ISO）；null 见于旧记录 */
  frozenAt: string | null;
  /** 最近一次失败时间（ISO） */
  lastFailedAt: string | null;
  /** 该 Key 当前生效的策略 */
  circuitPolicy: EffectiveCircuitPolicy;
}

/** GET /circuits 的响应信封 */
export interface CircuitsResponse {
  data: CircuitRow[];
  total: number;
}

/** POST /circuits/reset 的响应 */
export interface CircuitResetResponse {
  reset: boolean;
  /** 重置后仍处于冻结/半开的候选数 */
  remaining: number;
}
