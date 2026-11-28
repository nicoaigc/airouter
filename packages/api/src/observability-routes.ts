/**
 * 管理面 · 日志与统计（FR-18 / §10.3 核心看板）。
 *
 * 这一层只做「查询 + 形状整形」，不做任何聚合计算 —— 聚合都在 SQL 里做完。
 * 理由：把上百万条日志拉到 Node 里再 reduce，会让管理面在数据量上来后
 * 直接卡死，而这类"本地就我一个人用"的功能最容易被写成这样。
 */
import type { FastifyInstance } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import { deriveAlerts } from '@airouter/core';
import {
  aggregateStats,
  cleanupExpired,
  readRetentionStatus,
  countRequestLogsFiltered,
  listRequestLogs,
  listOperationTracesPaged,
  countByErrorSource,
  countByStatus,
  loadRateLimitStrategies,
  reconcileUsage,
  findDuplicateForwarding,
  readSuccessRate,
  readSuccessTimeline,
  aggregateByAlias,
  aggregateByClientKey,
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  type CleanupOptions,
  type Database,
  type RetentionPolicy,
} from '@airouter/storage';
import { traceIdFor } from './trace';

/** 时间窗参数解析：接受 ISO 字符串，非法则返回 null（由调用方报 400） */
function parseDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 把秒数说成人话，避免使用者自己算 18000 秒是几小时 */
function humanWindow(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600} 小时`;
  if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
  return `${seconds} 秒`;
}

export function registerObservabilityRoutes(
  app: FastifyInstance,
  db: Database,
  policy?: RetentionPolicy
): void {
  const P = '/api/v1/admin';

  /**
   * 日志列表。
   *
   * 明确**不接受**任何形式的 "include body" 参数 —— 库里没有正文字段，
   * 就算传了也无处可取。这里不做参数校验而直接忽略，是因为
   * 「多传一个未知参数就报错」会让前端联调很痛苦，而它的语义本身就是安全的。
   */
  app.get<{
    Querystring: {
      from?: string; to?: string; status?: string; errorSource?: string;
      accountPk?: string; model?: string;
      limit?: string; offset?: string;
    };
  }>(`${P}/logs`, async (req, reply) => {
    const from = parseDate(req.query.from);
    const to = parseDate(req.query.to);
    if (req.query.from && !from) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid `from`', traceIdFor(req)));
    }
    if (req.query.to && !to) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid `to`', traceIdFor(req)));
    }

    const status = req.query.status === undefined ? undefined : Number(req.query.status);
    if (req.query.status !== undefined && (!Number.isInteger(status) || status! < 100 || status! > 599)) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid `status`', traceIdFor(req)));
    }

    /**
     * 供应商按 accountPk 精确匹配而不是按显示名：日志里的 `account_name`
     * 是写入时的快照，账户后来改名会让"按当前名字筛"漏掉历史记录。
     * 下拉展示名字、提交 UUID，正好对上这个口径。
     */
    const accountPk = req.query.accountPk;
    if (accountPk && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountPk)) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid `accountPk`', traceIdFor(req)));
    }

    /** 上限挡住超长 LIKE pattern —— 它不是搜索词，是一条会扫全表的正则式 */
    const model = req.query.model?.trim();
    if (model && model.length > 200) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`model` must be at most 200 chars', traceIdFor(req)));
    }

    const limit = req.query.limit === undefined ? 200 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`limit` must be 1..1000', traceIdFor(req)));
    }

    /**
     * `offset` 上界不给死值，只挡负数与非整数。
     *
     * 卡一个"最大偏移"等于替使用者决定"你不需要看那么久以前的日志"，
     * 而翻到很深的页是**合法**的（排查半个月前的某次故障）。
     * 真正的成本上限由 `limit ≤ 1000` 与 `from/to` 共同约束。
     */
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(offset) || offset < 0) {
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`offset` must be an integer >= 0', traceIdFor(req)));
    }

    const filter = {
      ...(from ? { fromUtc: from } : {}),
      ...(to ? { toUtc: to } : {}),
      ...(status !== undefined ? { statusCode: status } : {}),
      ...(req.query.errorSource ? { errorSource: req.query.errorSource } : {}),
      ...(accountPk ? { accountPk } : {}),
      ...(model ? { model } : {}),
    };

    /**
     * ── 返回信封而不是裸数组（D-56）──
     *
     * 分页必须知道"总共多少条"，否则界面只能显示"本页 50 条"，
     * 使用者无法判断"是不是还有下一页"、也看不出"筛完只剩 3 条"。
     *
     * 刻意**不**做"不传 offset 就返回数组、传了就返回信封"那种兼容：
     * 同一端点两种形状，调用方每次都得先判断 `Array.isArray`，
     * 而这种分支往往只在某一侧被测到。
     *
     * `total` 用**同一套筛选条件**计数 —— 若用全表总数，
     * 按状态码筛选后分页条会说"共 500 条"却只有 2 页内容。
     */
    const [rows, total] = await Promise.all([
      listRequestLogs(db, { ...filter, limit, offset }),
      countRequestLogsFiltered(db, filter),
    ]);
    return { data: rows, total, limit, offset };
  });

  /** 统计汇总（看板顶部 KPI）。默认最近 24 小时。 */
  app.get<{ Querystring: { from?: string; to?: string; usageMode?: string } }>(
    `${P}/stats`,
    async (req, reply) => {
      const now = new Date();
      const from = parseDate(req.query.from) ?? new Date(now.getTime() - 24 * 3600_000);
      const to = parseDate(req.query.to) ?? now;
      if (from.getTime() >= to.getTime()) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`from` must be before `to`', traceIdFor(req)));
      }
      const mode = req.query.usageMode;
      if (mode !== undefined && !['native', 'estimated', 'unknown'].includes(mode)) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, 'invalid `usageMode`', traceIdFor(req)));
      }

      const totals = await aggregateStats(db, {
        fromUtc: from,
        toUtc: to,
        ...(mode ? { usageMode: mode as 'native' | 'estimated' | 'unknown' } : {}),
      });

      /**
       * 成功率必须从**明细表**算，不能从聚合表的 success/requests 算。
       *
       * 聚合表里没有失败请求（account_pk / key_pk 是 NOT NULL，
       * 而 all_failed 时根本没有单一账户与 Key 可归属），
       * 于是 `success / requests` 的分子分母都只剩成功的那部分 ——
       * 结果恒等于 100%。上游全挂了仪表盘也是绿的。
       *
       * 这里 `requests` / `success` / `failed` 三个字段全部改用明细口径，
       * 让它们互相自洽（success + failed + unknown === total）。
       * token 类指标仍取自聚合表：那是用量口径，与成功率无关。
       */
      const rate = await readSuccessRate(db, { fromUtc: from, toUtc: to });

      /**
       * FR-26：estimated / unknown 必须单独可见，不能只给一个合计 ——
       * 否则使用者会以为"总数都是精确的"，而其中可能含估算值。
       */
      const byMode = await Promise.all(
        (['native', 'estimated', 'unknown'] as const).map(async (m) => {
          const s = await aggregateStats(db, { fromUtc: from, toUtc: to, usageMode: m });
          return { mode: m, requests: s.requests, inputTokens: s.inputTokens, outputTokens: s.outputTokens };
        })
      );

      return {
        from: from.toISOString(),
        to: to.toISOString(),
        // token 与延迟取自聚合表（用量口径）
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cachedTokens: totals.cachedTokens,
        avgLatencyMs: totals.avgLatencyMs,
        /**
         * 请求数与成功/失败取自明细表（成败口径）。
         *
         * 覆盖 `...totals` 里的 requests / success —— 那两个来自聚合表，
         * 只包含成功请求。故意显式写出而不是偷偷覆盖：读者应当能一眼看出
         * 「这几个数不是同一个来源」，否则下次有人改聚合表时
         * 会以为这里的 requests 也跟着变。
         *
         * 恒等式：success + failed + unknown === requests
         */
        requests: rate.total,
        success: rate.success,
        failed: rate.failed,
        /**
         * unknown：迁移前写入、没有 is_success 的历史行。
         * 单独暴露而不是悄悄塞进分母 —— 使用者得知道
         * "这个百分比覆盖了哪些数据"。
         */
        unknownSuccess: rate.unknown,
        // 成功率在没有请求时是 null 而不是 0：0% 会被看成"全挂了"
        successRate: rate.successRate,
        byUsageMode: byMode.filter((m) => m.requests > 0),
        /**
         * 按别名 / 按 Key 的消耗（D-67）。
         *
         * 两者都从**明细表**算，与 `byUsageMode`（聚合表）不是一个来源 ——
         * 所以它们包含失败请求，而 `byUsageMode` 不包含。这个差异是刻意的：
         * 「这个别名花了多少」必须算上失败尝试，否则路由配错导致的反复失败
         * 会显示成零消耗，看起来像"这个别名没人用"。
         *
         * 放在同一个响应里而不是两个端点：看板一次刷新要同时用到
         * KPI、分项、按别名、按 Key 四块，多两次往返只会让首屏更慢。
         */
        byAlias: await aggregateByAlias(db, { fromUtc: from, toUtc: to }),
        byClientKey: await aggregateByClientKey(db, { fromUtc: from, toUtc: to }),
      };
    }
  );

  /**
   * 成功率趋势（每分钟）。给看板折线图用。
   *
   * 为什么单独一个端点而不是塞进 /stats：
   * 趋势的时间粒度与窗口粒度不同（24 小时窗口下每分钟一个点 = 1440 个点），
   * 而 /stats 只需要一个汇总数。合在一起会让"只要一个 KPI"的调用
   * 也得付全量聚合的代价。
   */
  app.get<{ Querystring: { from?: string; to?: string } }>(
    `${P}/stats/success-timeline`,
    async (req, reply) => {
      const now = new Date();
      const from = parseDate(req.query.from) ?? new Date(now.getTime() - 24 * 3600_000);
      const to = parseDate(req.query.to) ?? now;
      if (from.getTime() >= to.getTime()) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`from` must be before `to`', traceIdFor(req)));
      }
      const points = await readSuccessTimeline(db, { fromUtc: from, toUtc: to });
      return {
        from: from.toISOString(),
        to: to.toISOString(),
        /**
         * 桶按时间升序，且**不含空桶**。
         * 前端画图时应把 null 视为断点而不是 0 ——
         * "这一分钟没有请求"与"这一分钟全部失败"是两件事。
         */
        points,
      };
    }
  );

  /**
   * 限流状态（FR-13）。
   *
   * 为什么要暴露：限流最典型的故障是「配了但不生效」——
   * 策略没加载、strategy_type 拼错、window_seconds 被写成字符串。
   * 三种情况的症状都是"请求畅通无阻"，光看 429 有没有出现分辨不出来。
   * 给出加载了多少条、跳过了多少条，才能一眼看出"是不是根本没生效"。
   */
  app.get(`${P}/rate-limit`, async () => {
    const { loaded, skipped } = await loadRateLimitStrategies(db);
    const reloader = (app as unknown as { reloadRateLimit?: () => Promise<number> }).reloadRateLimit;
    return {
      strategies: loaded.map((l) => ({
        typeKey: l.typeKey,
        strategy: l.config.strategy,
        windowSeconds: l.config.windowSeconds,
        maxRequests: l.config.maxRequests,
        /** 人类可读的窗口描述，避免使用者自己算 18000 秒是几小时 */
        windowHuman: humanWindow(l.config.windowSeconds),
      })),
      /**
       * 配了但解析失败的行。**必须单独列出**而不是只记日志：
       * "我明明配了 1500 次/5 小时"却限不住，答案往往就在这个数组里。
       */
      skipped,
      /** 当前实例是否真的把策略装进了限流器 */
      active: typeof reloader === 'function',
    };
  });

  /** 热重建：改完 provider_types 后调它，不重启生效 */
  app.post(`${P}/rate-limit/reload`, async (_req, reply) => {
    const reloader = (app as unknown as { reloadRateLimit?: () => Promise<number> }).reloadRateLimit;
    if (typeof reloader !== 'function') {
      return reply.code(503).send(errorBody(
        ERROR_CODES.STORAGE_UNAVAILABLE,
        'rate limiter is not wired in this instance',
        traceIdFor(_req),
      ));
    }
    const count = await reloader();
    return { reloaded: count };
  });

  /**
   * 告警（FR-20）。**从日志派生，不维护状态机**。
   *
   * 为什么不做 alerts 表：见 core/alerts.ts 头注释 ——
   * 状态机最难的是"什么时候算恢复"，做错会产生永远亮着的红点，
   * 而使用者会逐渐学会忽略它，那比没有告警更糟。
   *
   * 时间过滤**统一走 UTC 范围构造**（PRD 明确要求）：
   * 旧系统用字符串比较日期，跨 UTC+8 日界会漏数据。
   * 这里全部转成 Date 再比较，不用任何字符串比较。
   */
  app.get<{ Querystring: { from?: string; to?: string } }>(
    `${P}/alerts`,
    async (req, reply) => {
      const now = new Date();
      const from = parseDate(req.query.from) ?? new Date(now.getTime() - 24 * 3600_000);
      const to = parseDate(req.query.to) ?? now;
      if (from.getTime() >= to.getTime()) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`from` must be before `to`', traceIdFor(req)));
      }

      const win = { fromUtc: from, toUtc: to };
      const [byStatus, byErrorSource, rate, dupes] = await Promise.all([
        countByStatus(db, win),
        countByErrorSource(db, win),
        readSuccessRate(db, win),
        findDuplicateForwarding(db, win),
      ]);

      const allFailed = byErrorSource
        .filter((r) => r.errorSource === 'all_failed')
        .reduce((s, r) => s + r.count, 0);

      const alerts = deriveAlerts({
        byStatus,
        byErrorSource,
        totalRequests: rate.total,
        window: win,
        successRate: rate.successRate,
        allFailedCount: allFailed,
        duplicateForwardingCount: dupes.length,
      });

      return {
        from: from.toISOString(),
        to: to.toISOString(),
        /** 告警数组，已按 severity 排序（critical 在前） */
        alerts,
        summary: {
          total: alerts.length,
          critical: alerts.filter((a) => a.severity === 'critical').length,
          warning: alerts.filter((a) => a.severity === 'warning').length,
          info: alerts.filter((a) => a.severity === 'info').length,
        },
        /** 派生依据，便于核对"为什么没报警" */
        basis: {
          totalRequests: rate.total,
          successRate: rate.successRate,
          byStatus,
        },
      };
    }
  );

  /**
   * T+1 用量对账（FR-22）。
   *
   * 默认对账"昨天整天"（UTC）：T+1 的语义就是"昨天的账今天对"。
   * 也允许显式传 from/to 做任意区间对账（排查时很有用）。
   *
   * 同时返回重复转发告警 —— 两者都是"用量可信度"的一部分，
   * 分两个接口会让使用者忘了看其中一个。
   */
  app.get<{ Querystring: { from?: string; to?: string } }>(
    `${P}/reconcile`,
    async (req, reply) => {
      const now = new Date();
      let from: Date;
      let to: Date;

      if (req.query.from || req.query.to) {
        from = parseDate(req.query.from) ?? new Date(now.getTime() - 24 * 3600_000);
        to = parseDate(req.query.to) ?? now;
      } else {
        /**
         * 默认"昨天"：从今天 UTC 零点往前推一天。
         * 用 UTC 而不是本地时区 —— 聚合桶按 UTC 分，
         * 混用会让窗口边界与桶边界错开，对账出现假差异。
         */
        const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        to = new Date(todayUtc);
        from = new Date(todayUtc - 24 * 3600_000);
      }

      if (from.getTime() >= to.getTime()) {
        return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, '`from` must be before `to`', traceIdFor(req)));
      }

      const report = await reconcileUsage(db, { fromUtc: from, toUtc: to });
      const duplicates = await findDuplicateForwarding(db, { fromUtc: from, toUtc: to });

      return {
        ...report,
        /**
         * 重复转发告警。**非空就是问题**：说明幂等没有生效，
         * 同一个键打了多次上游，可能已经重复计费。
         */
        duplicateForwarding: duplicates,
        alerts: [
          ...(report.balanced ? [] : [{
            kind: 'usage_mismatch',
            severity: 'high',
            message: report.verdict,
          }]),
          ...duplicates.map((d) => ({
            kind: 'duplicate_forwarding',
            severity: 'high',
            message:
              `idempotency_key "${d.idempotencyKey}" 被转发 ${d.forwardedTimes} 次` +
              `（共 ${d.totalLogs} 条日志），可能重复计费`,
          })),
        ],
      };
    }
  );

  /**
   * 保留期参数：默认取注入的策略（与自动清理同源），且必须落在
   * [1, MAX_RETENTION_DAYS]。只校验 `>= 1` 是不够的 ——
   * 那等于允许传 `99999`，把「保留上限」变成空话。
   */
  const defaultRetentionDays = policy?.retentionDays ?? DEFAULT_RETENTION_DAYS;

  function parseRetentionDays(v: unknown): number | null {
    if (v === undefined) return defaultRetentionDays;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > MAX_RETENTION_DAYS) return null;
    return n;
  }

  /**
   * 自动清理与手动清理共用同一套阈值。
   * 分叉的后果是「界面说会删 3 万行，点了却只删了时间超期的 20 行」，
   * 使用者会以为清理坏了 —— 实际上只是两边参数不同。
   */
  function cleanupOpts(days: number): CleanupOptions {
    return {
      retentionDays: days,
      ...(policy?.maxLogRows !== undefined ? { maxLogRows: policy.maxLogRows } : {}),
    };
  }

  /** 保留期状态：现在有多少、上限多少、按哪个阈值清、这一轮会删掉多少 */
  app.get<{ Querystring: { retentionDays?: string } }>(`${P}/retention`, async (req, reply) => {
    const days = parseRetentionDays(req.query.retentionDays);
    if (days === null) {
      return reply.code(400).send(errorBody(
        ERROR_CODES.INVALID_REQUEST,
        '`retentionDays` must be an integer in 1..' + MAX_RETENTION_DAYS,
        traceIdFor(req)
      ));
    }
    const r = await readRetentionStatus(db, cleanupOpts(days));
    return {
      retentionDays: r.retentionDays,
      maxLogRows: r.maxLogRows,
      totalLogs: r.totalLogs,
      totalStats: r.totalStats,
      /** 超了行数上限就是真告警：说明清理速度追不上写入速度 */
      overRowLimit: r.overRowLimit,
      triggeredBy: r.triggeredBy,
      cutoff: r.cutoff.toISOString(),
      timeCutoff: r.timeCutoff.toISOString(),
      rowCutoff: r.rowCutoff?.toISOString() ?? null,
      expiredLogs: r.expiredLogs,
      expiredStats: r.expiredStats,
    };
  });

  /**
   * 手动触发清理。
   *
   * 用 POST 而不是 DELETE：它不是一个"删除某资源"的操作，
   * 而是一个"执行维护任务"的动作，且不可逆 —— 语义上更接近 POST。
   */
  app.post<{ Querystring: { retentionDays?: string } }>(`${P}/retention/cleanup`, async (req, reply) => {
    const days = parseRetentionDays(req.query.retentionDays);
    if (days === null) {
      return reply.code(400).send(errorBody(
        ERROR_CODES.INVALID_REQUEST,
        '`retentionDays` must be an integer in 1..' + MAX_RETENTION_DAYS,
        traceIdFor(req)
      ));
    }
    const result = await cleanupExpired(db, cleanupOpts(days));
    return {
      retentionDays: days,
      cutoff: result.cutoff.toISOString(),
      timeCutoff: result.timeCutoff.toISOString(),
      rowCutoff: result.rowCutoff?.toISOString() ?? null,
      triggeredBy: result.triggeredBy,
      logsDeleted: result.logsDeleted,
      statsDeleted: result.statsDeleted,
      // 明确告知还有剩余：否则使用者会以为已经清干净了
      truncated: result.truncated,
      durationMs: result.durationMs,
    };
  });

  /**
   * 操作留痕（FR-21 / 原型 P9）。
   *
   * `operation_traces` 表和 `listOperationTraces` 仓储函数早就有了，
   * 但一直没有任何 HTTP 端点 —— 文档 19 记为「有数据但页面没做」。
   * 这里补上只读出口，让系统配置页不必自己编造路径。
   *
   * 上限 200 与仓储默认值一致：留痕是排查用的短列表，不是分析数据源，
   * 不提供"翻到第 500 页"的能力，也不接受任意放大。
   */
  app.get<{ Querystring: { limit?: string; offset?: string } }>(
    `${P}/operation-traces`,
    async (req, reply) => {
      const rawLimit = req.query.limit;
      const rawOffset = req.query.offset;
      const limit = rawLimit === undefined ? 200 : Number(rawLimit);
      const offset = rawOffset === undefined ? 0 : Number(rawOffset);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '`limit` must be an integer in 1..200',
          traceIdFor(req)
        ));
      }
      if (!Number.isInteger(offset) || offset < 0) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '`offset` must be a non-negative integer',
          traceIdFor(req)
        ));
      }
      /**
       * 分页信封（D-67）。`total` 是**全量条数**而不是本页条数 ——
       * 少了它前端只能靠"本页是否满"猜还有没有下一页，
       * 而最后一页恰好满时就会多出一个空页。
       */
      const { rows, total } = await listOperationTracesPaged(db, { limit, offset });
      return {
        data: rows,
        meta: {
          total,
          limit,
          offset,
          hasMore: offset + rows.length < total,
        },
      };
    },
  );
}
