/**
 * 告警派生（FR-20）。
 *
 * ── 一个重要的设计判断：不引入"告警状态机" ──
 *
 * 常见做法是建一张 alerts 表，任务定期扫日志、发现异常就插一条告警记录，
 * 带去重与"已恢复"状态。这套东西在多人运维场景下很必要，
 * 但在这里是**过度设计**，理由有三：
 *
 *  1. 单人自用，告警的唯一消费者就是使用者自己打开看板。
 *     "推送"没有接收方，插一条记录进库只是给数据库多加一张表。
 *  2. 状态机最难的部分是"什么时候算恢复"。做错了会产生
 *     "永远亮着的红点"（没人点过它就不消）—— 那比没有告警更糟，
 *     因为使用者会逐渐学会忽略它。
 *  3. 日志与聚合本来就在库里且完整，**派生比记录更准确**：
 *     派生结果永远与当前数据一致，不会出现"告警说 3 条但日志有 5 条"。
 *
 * 所以这里的实现是：**查询时从日志派生**。这带来一个必须处理好的点 ——
 * 派生意味着每次查询都重算，所以查询必须走索引且限制窗口
 * （见 `derivedFrom` 的时间范围限制）。
 *
 * ── 分级规则（PRD 明确要求）──
 *   429  → warning：要么客户端太快，要么上游额度紧。都不算故障。
 *   5xx  → critical：上游或网关有实质问题。
 *   4xx  → info：多为调用方参数错，只需要"知道发生了"，不需要行动。
 */

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface DerivedAlert {
  /** 稳定的标识，便于前端做折叠/忽略（同一 kind+scope 视为同类） */
  kind: string;
  severity: AlertSeverity;
  /** 一句话结论，**必须自带数量**，不要让人再去别处查 */
  message: string;
  /** 该告警覆盖的时间范围（UTC） */
  scope: { from: string; to: string };
  /** 可选的行动建议。没有建议时不要写"请检查"，那是废话 */
  hint?: string;
}

export interface AlertInput {
  /** 窗口内按状态码分组的计数 */
  byStatus: Array<{ statusCode: number | null; count: number }>;
  /** 窗口内按 errorSource 分组的计数 */
  byErrorSource: Array<{ errorSource: string | null; count: number }>;
  /** 窗口内总请求数（含成功），用于算比例 */
  totalRequests: number;
  window: { fromUtc: Date; toUtc: Date };
  /** 成功率（0..1），null 表示窗口内没有可判定请求 */
  successRate: number | null;
  /** 上游全失败的次数（errorSource=all_failed） */
  allFailedCount: number;
  /** 重复转发的幂等键数量（FR-22 的告警） */
  duplicateForwardingCount?: number;
  /** 对账是否平衡。false 时产生一条 high 级别告警 */
  reconciled?: boolean;
}

/**
 * 阈值。
 *
 * 刻意写成常量而不是配置项：**告警阈值是最容易被"调松直到看不见"的东西**。
 * 做成可配置后，一旦某天觉得红点烦人，就会把 5xx 阈值从 1 调到 50，
 * 然后告警永久失效。固定阈值 + 明确的注释，比"灵活配置"更负责任。
 */
const THRESHOLDS = {
  /** 窗口内 5xx 达到这个数就报 critical */
  serverErrorCount: 1,
  /** 5xx 占比超过这个值也报 critical（即使绝对数不大） */
  serverErrorRatio: 0.2,
  /** 429 达到这个数报 warning */
  rateLimitCount: 5,
  /** 成功率低于这个值报 warning */
  lowSuccessRate: 0.95,
  /** 单个 4xx 状态码达到这个数才报 info（零星错误不值得提） */
  clientErrorCount: 10,
} as const;

/**
 * 从统计数据派生告警。
 *
 * 纯函数：输入是已经查好的聚合结果，不碰数据库。
 * 这样它可以被精确单测，也便于将来换数据源（比如接监控系统）。
 */
export function deriveAlerts(input: AlertInput): DerivedAlert[] {
  const alerts: DerivedAlert[] = [];
  const scope = {
    from: input.window.fromUtc.toISOString(),
    to: input.window.toUtc.toISOString(),
  };

  /* ── 5xx：最严重，先算 ── */
  const serverErrors = input.byStatus
    .filter((r) => r.statusCode !== null && r.statusCode >= 500)
    .reduce((s, r) => s + r.count, 0);

  if (serverErrors >= THRESHOLDS.serverErrorCount) {
    const ratio = input.totalRequests > 0 ? serverErrors / input.totalRequests : 0;
    /**
     * 分两档措辞：
     *  - 占比高（≥20%）→ 明确说"大面积失败"，这通常是上游集体挂或配置错
     *  - 占比低 → 说"偶发"，可能是某个候选在抖
     * 两者行动完全不同，混成一句话等于没说。
     */
    const isWidespread = ratio >= THRESHOLDS.serverErrorRatio;
    alerts.push({
      kind: 'upstream_5xx',
      severity: 'critical',
      message: isWidespread
        ? `${serverErrors} 次 5xx（占 ${(ratio * 100).toFixed(1)}%），大面积失败，疑似上游集体不可用或配置错误`
        : `${serverErrors} 次 5xx（占 ${(ratio * 100).toFixed(1)}%），偶发失败`,
      scope,
      hint: isWidespread
        ? '先看供应商页的账户状态与 base_url，再看日志里的 errorSource'
        : '看日志里的 trace_id 定位是哪个候选失败；若集中在同一 key_pk，考虑停用该 Key',
    });
  }

  /* ── 全候选失败：这是"请求真的没成"的最强信号 ── */
  if (input.allFailedCount > 0) {
    alerts.push({
      kind: 'all_candidates_failed',
      severity: 'critical',
      message: `${input.allFailedCount} 次请求的所有候选都失败，客户端收到 503`,
      scope,
      hint: '这类请求一条都没成功，用量的下降会直接体现在看板上；优先检查熔断状态与 Key 是否全部停用',
    });
  }

  /* ── 成功率 ── */
  if (input.successRate !== null && input.successRate < THRESHOLDS.lowSuccessRate) {
    alerts.push({
      kind: 'low_success_rate',
      severity: input.successRate < 0.8 ? 'critical' : 'warning',
      message: `窗口内成功率 ${(input.successRate * 100).toFixed(1)}%，低于 ${THRESHOLDS.lowSuccessRate * 100}% 基线`,
      scope,
    });
  }

  /* ── 429：不是故障，但要看 ── */
  const rateLimited = input.byStatus
    .filter((r) => r.statusCode === 429)
    .reduce((s, r) => s + r.count, 0);

  if (rateLimited >= THRESHOLDS.rateLimitCount) {
    /**
     * 429 有两种来源，必须区分清楚：
     *  - 网关自己限的（errorSource=rate_limit）→ 说明本地策略在起作用
     *  - 上游限的（errorSource=all_failed 且含 rate_limited）→ 上游额度紧
     * 混淆会让人去改错地方：改本地阈值没用，如果实际是上游限的。
     */
    const localLimited = input.byErrorSource
      .filter((r) => r.errorSource === 'rate_limit')
      .reduce((s, r) => s + r.count, 0);
    const isMostlyLocal = localLimited >= rateLimited / 2;

    alerts.push({
      kind: 'rate_limited',
      severity: 'warning',
      message: isMostlyLocal
        ? `${rateLimited} 次 429，其中 ${localLimited} 次由本地限流策略拦截`
        : `${rateLimited} 次 429，主要来自上游额度限制`,
      scope,
      hint: isMostlyLocal
        ? '若是自己压测触发的，可忽略；若是正常使用被拦，检查 provider_types 里的限流配置'
        : '上游额度已紧，考虑增加备用 Key 或调整选路优先级',
    });
  }

  /* ── 4xx：只报数量大的，零星错误不值得提 ── */
  for (const row of input.byStatus) {
    if (row.statusCode === null) continue;
    if (row.statusCode < 400 || row.statusCode >= 500) continue;
    if (row.statusCode === 429) continue; // 已单独处理
    if (row.count < THRESHOLDS.clientErrorCount) continue;

    alerts.push({
      kind: `client_error_${row.statusCode}`,
      severity: 'info',
      message: `${row.count} 次 ${row.statusCode}，多为调用方参数或鉴权问题`,
      scope,
    });
  }

  /* ── 用量口径 ── */
  if (input.reconciled === false) {
    alerts.push({
      kind: 'usage_mismatch',
      severity: 'critical',
      message: '明细与聚合的用量不一致，说明统计链路有 bug',
      scope,
      hint: '调 GET /api/v1/admin/reconcile 看具体差在哪个字段',
    });
  }

  if (input.duplicateForwardingCount !== undefined && input.duplicateForwardingCount > 0) {
    alerts.push({
      kind: 'duplicate_forwarding',
      severity: 'critical',
      message: `${input.duplicateForwardingCount} 个幂等键被转发了多次，可能重复计费`,
      scope,
      hint: '检查是否有并发请求绕过了幂等判定；调 /reconcile 看具体是哪些键',
    });
  }

  /**
   * 排序：critical 在前，同级按 kind 字典序。
   *
   * 排序不是为了好看 —— 使用者扫一眼要先看到该行动的。
   * 按插入顺序输出会让 critical 埋在一堆 info 中间。
   */
  const weight: Record<AlertSeverity, number> = { critical: 0, warning: 1, info: 2 };
  return alerts.sort((a, b) => {
    const d = weight[a.severity] - weight[b.severity];
    return d !== 0 ? d : a.kind.localeCompare(b.kind);
  });
}
