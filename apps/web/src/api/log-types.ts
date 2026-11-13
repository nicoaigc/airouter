/**
 * 请求日志与统计的类型（D-56）。
 *
 * 与 `catalog-types.ts` / `plugin-auth-types.ts` 同样的理由：`client.ts`
 * 贴着 800 行门禁，而类型定义是纯数据形状、与请求装配无关，
 * 本来就该能单独被引用。
 *
 * 这里只搬类型，不搬 `request` 调用 —— `request` 在 `client.ts` 里，
 * 反向 import 会成环。这是本仓库拆 `client.ts` 的既定套路。
 */

/**
 * `GET /logs` 的分页信封（D-56）。
 *
 * `total` 是按**同一套筛选条件**算的，不是全表总数 —— 后者会让
 * "筛选后只剩 3 条"时界面仍显示"共 500 条 / 10 页"，
 * 翻到第 2 页却是空的。
 */
export interface LogsPage {
  data: RequestLogRow[];
  total: number;
  limit: number;
  offset: number;
}

export interface RequestLogRow {
  traceId: string;
  startedAt: string;
  endedAt: string | null;
  statusCode: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /**
   * 真正被投递到的账户（D-54）。
   *
   * `accountName` 是**写入时的快照**，可能与账户现在的名字不同 ——
   * 日志是历史事实，账户后来改名不该改写它。
   */
  accountPk?: string | null;
  accountName?: string | null;
  /** 客户端请求的别名 */
  model?: string | null;
  /**
   * 上游真实模型名。降级时与 `model` 不同，
   * 例如请求 `ai/glm-5.3-flash`、实际打 `zai_glm-5.3-flash`。
   */
  realModel?: string | null;
  fallbackCount: number;
  errorSource: string | null;
  usageMode: string;
  requestShape: Record<string, unknown> | null;
}

export interface StatsResponse {
  from: string;
  to: string;
  /**
   * 请求总数：**含失败**。取自 request_logs 明细，不是用量聚合表。
   *
   * 恒等式：success + failed + unknownSuccess === requests
   */
  requests: number;
  success: number;
  /** 失败数（4xx/5xx）。原先没有这个字段 —— 因为失败根本不进聚合表。 */
  failed: number;
  /**
   * 迁移前写入、没有 is_success 的历史行。
   * 不进成功率分母，单独暴露以免读者不知道百分比覆盖了哪些数据。
   */
  unknownSuccess: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  avgLatencyMs: number | null;
  successRate: number | null;
  byUsageMode: Array<{ mode: string; requests: number; inputTokens: number; outputTokens: number }>;
}
