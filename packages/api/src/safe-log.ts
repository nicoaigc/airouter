/**
 * 写请求日志的统一入口（数据面）。
 *
 * 抽成独立文件的两个理由：
 *  1. `chat-routes.ts` 已接近 800 行门禁，而这段逻辑与路由本身无关；
 *  2. 「写日志失败不能影响主链路」是一条**独立的正确性约束**，
 *     值得有自己的注释与测试边界，而不是埋在路由文件末尾。
 */
import {
  incrementRequestStats,
  writeRequestLog,
  type Database,
  type FailureCandidateSummary,
} from '@airouter/storage';
import type { extractShape } from '@airouter/storage';

export interface SafeLogInput {
  traceId: string;
  startedAt: Date;
  endedAt: Date;
  /**
   * 上游首个**可交付内容**到达的时间。
   *
   * 这个字段原先**从来没有被写过**（sse-writer 的 onFirstChunk 是空实现），
   * 导致日志里恒为 null，排查时分不清「首块前失败」和「首块后失败」——
   * 而这两者的处理策略完全不同（前者能换候选，后者不能）。
   */
  firstChunkAt?: Date | null;
  statusCode: number;
  clientKeyPk?: string | null;
  keyPk?: string;
  accountPk?: string;
  /**
   * 账户展示名（D-54）。
   *
   * 为什么连名字一起存，而不是查询时 join `accounts`：
   * 日志是**历史事实**。账户后来改了名、甚至被删了，那条历史仍然是
   * "当时打到了 WB3043"，不该跟着变或变成一串孤立 UUID。
   */
  accountName?: string;
  /** 客户端请求的别名 */
  model?: string;
  /**
   * 上游真实模型名（D-54）。
   *
   * 与 `model` 分开不是冗余：降级/映射时两者会不一致
   * （请求 `ai/glm-5.3-flash`、实际打 `zai_glm-5.3-flash`），
   * 排查"为什么答案风格变了"靠的正是这个差异。
   */
  realModel?: string;
  fallbackCount?: number;
  errorSource?: string | null;
  shape?: ReturnType<typeof extractShape> | null;
  usage?: { input: number; output: number; cached: number; mode: 'native' | 'estimated' | 'unknown' };
  errorMessage?: string;
  /**
   * all_failed 专属：与 503 响应 details.candidates 同源的候选摘要。
   * 只在这里接一次，存储层再做长度与字段白名单兜底。
   */
  failureCandidates?: FailureCandidateSummary[] | null;
  /** 流式专用：chunk 数。取值来自 SseWriter 的终态回调。 */
  stream?: { chunks: number };
  /** 幂等键（FR-22）。命中重放时也要记，便于对账 */
  idempotencyKey?: string | null;
}

/**
 * 写日志与用量聚合，**永不抛异常**。
 *
 * 为什么必须吞异常：请求已经成功了，因为日志表满/锁就返回 500 是典型的
 * 本末倒置。但必须打 warn —— 丢一条日志不可怕，不知道自己在丢才可怕。
 */
export async function safeLog(db: Database, input: SafeLogInput): Promise<void> {
  const usage = input.usage ?? { input: 0, output: 0, cached: 0, mode: 'unknown' as const };
  try {
    await writeRequestLog(db, {
      traceId: input.traceId,
      startedAt: input.startedAt,
      firstChunkAt: input.firstChunkAt ?? null,
      endedAt: input.endedAt,
      statusCode: input.statusCode,
      inputTokens: usage.input,
      outputTokens: usage.output,
      cachedTokens: usage.cached,
      keyPk: input.keyPk ?? null,
      clientKeyPk: input.clientKeyPk ?? null,
      accountPk: input.accountPk ?? null,
      accountName: input.accountName ?? null,
      model: input.model ?? null,
      realModel: input.realModel ?? null,
      fallbackCount: input.fallbackCount ?? 0,
      errorSource: input.errorSource ?? null,
      converterVersion: null,
      idempotencyKey: input.idempotencyKey ?? null,
      usageMode: usage.mode,
      pluginId: null,
      shape: input.shape ?? null,
      failureCandidates: input.failureCandidates ?? null,
    });

    /**
     * 只有成功、且拿到 Key 与账户时才累加**用量**聚合。
     *
     * 注意这里的 `success: true` 是常态：能走到这一步的必然成功。
     * 所以 `request_stats_minute.success` **不能用来算成功率** ——
     * 它的分母 requests 里也只有成功请求，比值恒为 100%。
     *
     * 失败请求的账户/Key 归属是不确定的（all_failed 时根本没有单一候选），
     * 硬塞一个占位 UUID 会污染"按账户看用量"这个维度的正确性。
     * 因此成败口径统一走 `request_logs`（见 readSuccessRate）：
     * 那张表记录每一次请求，且 is_success 由 statusCode 推导。
     *
     * 一句话：**聚合表管"用了多少"，明细表管"成了没有"。**
     */
    if (input.statusCode === 200 && input.keyPk && input.accountPk && input.clientKeyPk && input.model) {
      await incrementRequestStats(db, {
        bucketUtc: input.endedAt,
        model: input.model,
        accountPk: input.accountPk,
        clientKeyPk: input.clientKeyPk,
        keyPk: input.keyPk,
        usageMode: usage.mode,
        success: true,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cachedTokens: usage.cached,
        latencyMs: input.endedAt.getTime() - input.startedAt.getTime(),
      });
    }
  } catch (err) {
    // 明确打 warn 而不是静默：丢一条日志本身不可怕，不知道自己在丢才可怕
    console.warn('[data-plane] failed to write request log', {
      traceId: input.traceId,
      error: (err as Error).message,
    });
  }
}
