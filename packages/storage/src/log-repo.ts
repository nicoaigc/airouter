/**
 * 请求日志与请求画像（FR-18 / FR-29 / D-14）。
 *
 * **本文件不接收任何请求或响应正文。** 这不是"默认不记"，而是类型上就不可传：
 * `LogInput` 里没有任何可以放下 messages / content / 工具参数的字段。
 * 想加一个"临时开启"的开关也做不到，因为表里没有对应列，schema 有断言守着。
 *
 * 替代方案是请求画像 `request_shape`：只装整数与枚举，
 * 用来回答"这个请求长什么样"（多少条消息、有没有图片、用了哪些工具），
 * 而不回答"它说了什么"。排查 90% 的问题只需要前者。
 */
import { and, desc, eq, gte, ilike, lt, or, sql } from 'drizzle-orm';
import type { Database } from './db';
import { requestLogs, type FailureCandidateSummary } from './schema';
import type { UsageMode } from '@airouter/core';

/**
 * 请求画像：单条上限 512 B（FR-29 硬约束）。
 *
 * 只允许整数与短枚举。工具名要截断 —— 完整工具名可能很长，
 * 而"用了几个工具、叫什么"已经足够定位问题。
 *
 * 用 `type` + 索引签名而不是 `interface`：drizzle 的 jsonb 列要求
 * `Record<string, unknown>`，而 interface 不满足索引签名约束。
 */
export type RequestShape = {
  /** 消息条数（不含 system） */
  msgCount: number;
  /** 角色序列，如 "s,u,a"；用首字母压缩体积 */
  roles: string;
  /** 估算的正文字节数（只记数量，不记内容） */
  bodyBytes: number;
  /** 是否含图片 */
  hasImage: boolean;
  /** 工具数量 */
  toolCount: number;
  /** 允许未来加整数/枚举字段，但永远不允许放文本内容 */
  [k: string]: string | number | boolean;
};

const MAX_TOOL_NAME = 24;

/** 从请求体提取画像。**只读结构，不读文本内容。** */
export function extractShape(body: unknown): RequestShape {
  const b = body as Record<string, unknown> | null;
  const messages = Array.isArray(b?.messages) ? b.messages : [];
  const tools = Array.isArray(b?.tools) ? b.tools : [];

  const roleSeq: string[] = [];
  let hasImage = false;
  for (const m of messages) {
    const msg = m as Record<string, unknown>;
    const role = typeof msg.role === 'string' ? msg.role : '?';
    roleSeq.push(role === 'assistant' ? 'a' : role === 'user' ? 'u' : role === 'system' ? 's' : '?');
    // 图片只看结构存在性：content 里有没有 image_url / image 类型的块
    const content = msg.content;
    if (Array.isArray(content)) {
      for (const part of content) {
        const p = part as Record<string, unknown>;
        if (p?.type === 'image_url' || p?.type === 'image') hasImage = true;
      }
    }
  }

  const toolNames = tools
    .map((t) => {
      const fn = (t as Record<string, unknown>)?.function as Record<string, unknown> | undefined;
      const name = typeof fn?.name === 'string' ? fn.name : String((t as Record<string, unknown>)?.name ?? '');
      return name.slice(0, MAX_TOOL_NAME);
    })
    .filter(Boolean);

  return {
    msgCount: messages.length,
    roles: roleSeq.join(','),
    // 只记字节数：这是体积维度，不是内容维度
    bodyBytes: safeByteLength(body),
    hasImage,
    toolCount: toolNames.length,
  };
}

function safeByteLength(v: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
  } catch {
    return 0;
  }
}

/** 兜底：画像超 512 B 时降级为最小版本（roles 可能很长） */
export function capShape(shape: RequestShape): RequestShape {
  const size = (s: RequestShape) => Buffer.byteLength(JSON.stringify(s), 'utf8');
  if (size(shape) <= 512) return shape;
  // 先砍 roles（它随消息数线性增长，是唯一可能爆的字段）
  return { ...shape, roles: shape.roles.slice(0, 64) };
}

/**
 * 候选失败摘要的写入兜底。
 *
 * 调用方已经脱敏，但这里再截一次：日志表是长期留存的地方，
 * 不能依赖"每个调用点都记得截断"。上限按候选数与实际池子留余量，
 * 超过部分丢掉 —— 40 条以后再多的候选也帮不上排查。
 */
export function capFailureCandidates(
  candidates: FailureCandidateSummary[],
): FailureCandidateSummary[] {
  return candidates.slice(0, 40).map((c) => ({
    ...(c.key !== undefined ? { key: String(c.key).slice(0, 8) } : {}),
    ...(c.account !== undefined ? { account: String(c.account).slice(0, 80) } : {}),
    ...(c.model !== undefined ? { model: String(c.model).slice(0, 120) } : {}),
    kind: String(c.kind).slice(0, 40),
    ...(c.status !== undefined ? { status: Number(c.status) } : {}),
    reason: String(c.reason ?? '').slice(0, 120),
  }));
}

export interface LogInput {
  traceId: string;
  startedAt: Date;
  endedAt: Date;
  firstChunkAt?: Date | null;
  statusCode: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  keyPk: string | null;
  clientKeyPk: string | null;
  /** 真正被投递到的账户（D-54）。all_failed 时没有单一候选，留 null */
  accountPk?: string | null;
  /** 账户展示名，按**写入时**的快照存 —— 账户后来改名不该改写历史 */
  accountName?: string | null;
  /** 客户端请求的别名 */
  model?: string | null;
  /** 上游真实模型名；降级时可能与别名分离 */
  realModel?: string | null;
  fallbackCount: number;
  errorSource: string | null;
  converterVersion: string | null;
  idempotencyKey: string | null;
  usageMode: UsageMode;
  pluginId: string | null;
  shape: RequestShape | null;
  /** 仅 all_failed：503 响应的候选失败摘要，写库前会再脱敏截断 */
  failureCandidates?: FailureCandidateSummary[] | null;
}

/** 499 = 本项目自定义的「客户端提前断开」（`client_aborted`），非 HTTP 标准码。 */
export const CLIENT_ABORTED_STATUS = 499;

/**
 * 由 statusCode 推导 `is_success`，**成功率口径的唯一事实源**。
 *
 * 三态而不是两态，是这个函数存在的全部理由：
 *  - `true`  2xx
 *  - `false` 明确失败（4xx/5xx/502...），计入成功率分母
 *  - `null`  **无法归因**：客户端提前断开（499）。既不是我们的错也不是上游的错
 *            （用户点停止 / 前端超时重发 / 关标签页），不能计入分母，
 *            否则用户每按一次"停止"成功率就掉一格。
 *
 * 抽成导出纯函数是为了能被穷尽单测 —— 这个判定错了不会报错，
 * 只会让看板上的数字慢慢失真，是典型"不测就永远发现不了"的缺陷。
 */
export function deriveIsSuccess(statusCode: number): boolean | null {
  if (statusCode === CLIENT_ABORTED_STATUS) return null;
  return statusCode >= 200 && statusCode < 300;
}

/**
 * 写一条请求日志。
 *
 * `onConflictDoNothing`：同一 trace_id 重复写是可能的（客户端重试 + 幂等键场景），
 * 覆盖会丢掉第一次的真实耗时。保留首次更接近事实。
 *
 * `is_success` **由 statusCode 推导，不由调用方传入**。
 * 原因：这是个纯派生值，一旦做成入参，9 个调用点里迟早有一个传错或忘传 ——
 * 而成功率是给人看"系统健康不健康"的指标，它错了比没有更糟。
 * 推导规则放在唯一入口，错误只可能出现在一处，且能被单测穷尽。
 *
 * ── 499 必须归 `null`（unknown），不能归 `false` ──
 * 499 是本项目自定义的"客户端提前断开"（`client_aborted`），不是 HTTP 标准码。
 * 它既不是我们的失败，也不是上游的失败：用户点了"停止"、前端超时重发、
 * 浏览器关标签页，都会产生 499。
 *
 * 若按 `statusCode >= 200 && < 300` 一刀切，499 会落进 `failed` 分支，
 * 结果是**用户每按一次"停止"，看板上的成功率就掉一格**，看起来像网关越来越差。
 * 原项目（AIProvider）用 `log_status = -1` 哨兵来避开这个陷阱，思路是对的：
 * 中断的请求不进成功率分母。这里用 `null` 达到同样效果 ——
 * `readSuccessRate` 已经单列 `unknown` 计数，不会被静默吞掉。
 */
export async function writeRequestLog(db: Database, input: LogInput): Promise<void> {
  await db
    .insert(requestLogs)
    .values({
      traceId: input.traceId,
      startedAt: input.startedAt,
      firstChunkAt: input.firstChunkAt ?? null,
      endedAt: input.endedAt,
      statusCode: input.statusCode,
      isSuccess: deriveIsSuccess(input.statusCode),
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cachedTokens: input.cachedTokens,
      keyPk: input.keyPk,
      clientKeyPk: input.clientKeyPk,
      accountPk: input.accountPk ?? null,
      accountName: input.accountName ?? null,
      model: input.model ?? null,
      realModel: input.realModel ?? null,
      fallbackCount: input.fallbackCount,
      errorSource: input.errorSource,
      converterVersion: input.converterVersion,
      idempotencyKey: input.idempotencyKey,
      usageMode: input.usageMode,
      pluginId: input.pluginId,
      requestShape: input.shape ? capShape(input.shape) : null,
      failureCandidates: input.failureCandidates
        ? capFailureCandidates(input.failureCandidates)
        : null,
    })
    .onConflictDoNothing({ target: requestLogs.traceId });
}

export interface LogFilter {
  fromUtc?: Date;
  toUtc?: Date;
  statusCode?: number;
  errorSource?: string;
  /** 投递到的账户，精确匹配（UUID） */
  accountPk?: string;
  /** 模型关键字：匹配别名或真实模型名，大小写不敏感的子串 */
  model?: string;
  limit?: number;
  /** 跳过前 N 条（分页用）。不带时从第一条开始 */
  offset?: number;
}

/**
 * LIKE 的通配符转义。
 *
 * 不加这层的话，用户搜 `50%` 会变成 `50%` 通配符，把一半日志都捞出来；
 * 搜 `_` 同理。模型名里确实带这几种字符（`gpt-4o-mini` 的连字符没事，
 * 但 `claude_3` 的下划线有），必须当字面量处理。
 * PG 的 LIKE/ILIKE 默认转义符就是反斜杠，不必额外写 ESCAPE 子句。
 */
function escapeLike(v: string): string {
  return v.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** 把筛选条件编译成 SQL 片段，读列表与计数**必须共用同一份** */
function logConditions(filter: LogFilter) {
  const conditions = [];
  if (filter.fromUtc) conditions.push(gte(requestLogs.startedAt, filter.fromUtc));
  if (filter.toUtc) conditions.push(lt(requestLogs.startedAt, filter.toUtc));
  if (filter.statusCode !== undefined) conditions.push(eq(requestLogs.statusCode, filter.statusCode));
  if (filter.errorSource) conditions.push(eq(requestLogs.errorSource, filter.errorSource));
  if (filter.accountPk) conditions.push(eq(requestLogs.accountPk, filter.accountPk));
  if (filter.model) {
    const pattern = `%${escapeLike(filter.model)}%`;
    /*
     * 别名或真实模型任一命中即可。降级时两者会分离（请求 A 实际打 B），
     * 只查其中一列会让"我上次用的那个模型"在日志里查不到。
     */
    conditions.push(or(ilike(requestLogs.model, pattern), ilike(requestLogs.realModel, pattern))!);
  }
  return conditions;
}

/**
 * 读日志（管理面 P6 用）。默认 200 条上限，防止一次拉全表。
 *
 * ── 排序必须带 `traceId`（D-56）──
 * 只用 `started_at desc` 在**分页**场景下是不安全的：同一毫秒内产生的
 * 多条日志彼此没有确定顺序，数据库可以每次返回不同的排列。后果是翻页时
 * 第 2 页会重复第 1 页的行、同时又漏掉另一些行 —— 而且看起来"很正常"，
 * 因为每页内部都是有序的。
 *
 * 加一个唯一列做 tiebreaker 就把全序钉死了。用 `traceId` 而不是自增列：
 * 它本来就是主键（唯一），且不需要额外迁移。
 */
export async function listRequestLogs(db: Database, filter: LogFilter = {}) {
  const conditions = logConditions(filter);

  const base = db.select().from(requestLogs);
  const q = conditions.length > 0 ? base.where(and(...conditions)) : base;
  const limited = q
    .orderBy(desc(requestLogs.startedAt), desc(requestLogs.traceId))
    .limit(Math.min(filter.limit ?? 200, 1000));

  /** `offset(0)` 在 drizzle 里会生成 `offset 0`，无害；但不带更干净 */
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));
  return offset > 0 ? limited.offset(offset) : limited;
}

/**
 * 按**同一套筛选条件**计数（分页要显示"共 N 条"）。
 *
 * 为什么不复用 `countRequestLogs`：那个不带筛选，一旦用户按状态码过滤，
 * 分页条会显示全表总数，于是"共 500 条 / 每页 50"给出 10 页，
 * 实际只有 2 页有内容 —— 翻到第 3 页是空的，而界面说还有 7 页。
 */
export async function countRequestLogsFiltered(db: Database, filter: LogFilter = {}): Promise<number> {
  const conditions = logConditions(filter);
  const base = db.select({ n: sql<number>`count(*)::int` }).from(requestLogs);
  const q = conditions.length > 0 ? base.where(and(...conditions)) : base;
  const rows = await q;
  return Number(rows[0]?.n ?? 0);
}

export async function countRequestLogs(db: Database): Promise<number> {
  const rows = await db.select({ n: sql<number>`count(*)::int` }).from(requestLogs);
  return Number(rows[0]?.n ?? 0);
}

/**
 * 按状态码分组计数（FR-20 告警派生用）。
 *
 * 在 SQL 里 group by，不把日志全拉到 Node 里 reduce ——
 * 30 天几十万行全拉会直接把内存打满，而这类"本地自用工具"
 * 最容易被写成那样。
 */
export async function countByStatus(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date },
): Promise<Array<{ statusCode: number | null; count: number }>> {
  const rows = await db
    .select({
      statusCode: requestLogs.statusCode,
      count: sql<number>`count(*)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ))
    .groupBy(requestLogs.statusCode);

  return rows.map((r) => ({ statusCode: r.statusCode, count: Number(r.count) }));
}

/** 按 errorSource 分组计数（区分"谁导致的失败"） */
export async function countByErrorSource(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date },
): Promise<Array<{ errorSource: string | null; count: number }>> {
  const rows = await db
    .select({
      errorSource: requestLogs.errorSource,
      count: sql<number>`count(*)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ))
    .groupBy(requestLogs.errorSource);

  return rows.map((r) => ({ errorSource: r.errorSource, count: Number(r.count) }));
}

/**
 * 按窗口统计成功率。**分母取自明细表，不取自聚合表。**
 *
 * 这是本轮修掉的一个真实缺陷：原先失败请求不进 `request_stats_minute`
 * （因为该表的 account_pk / key_pk 是 NOT NULL，而 `all_failed` 时
 * 根本没有单一账户和 Key 可归属），结果 `success / requests` 里
 * 分子分母都只剩成功请求，成功率**恒等于 100%**。
 *
 * 危险之处不在于"数字不准"，而在于它看起来完全正常：
 * 上游全挂了，仪表盘照样显示 100%。使用者不会去怀疑一个漂亮指标。
 *
 * 为什么不给聚合表加一列：加列仍然要塞 account_pk / key_pk 的占位值，
 * 那些假 UUID 会污染"按账户看用量"的维度，代价更大。
 * 明细表本来就完整记录了每一次请求，用它当分母是唯一诚实的来源。
 * 代价是成功率查询要走 `request_logs`（30 天、复合索引），
 * 比读聚合表重 —— 但这个指标只在打开看板时算，不值得为它牺牲正确性。
 */
export async function readSuccessRate(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date }
): Promise<{
  total: number;
  success: number;
  failed: number;
  /** 历史行 is_success 为 null 的条数，单独暴露以免被静默计入分母 */
  unknown: number;
  successRate: number | null;
}> {
  const rows = await db
    .select({
      total: sql<number>`count(*)::int`,
      success: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is true)::int`,
      failed: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is false)::int`,
      unknown: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is null)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ));

  const r = rows[0];
  const total = Number(r?.total ?? 0);
  const success = Number(r?.success ?? 0);
  const failed = Number(r?.failed ?? 0);
  const unknown = Number(r?.unknown ?? 0);

  /**
   * 分母排除 unknown。
   *
   * 历史行没有 is_success，若把它们算进分母，成功率会因为
   * "迁移前的数据"而永久偏低，且无从解释。明确排除并在响应里
   * 单独给出 unknown 计数，使用者才知道"这个百分比只覆盖了哪些数据"。
   */
  const denom = success + failed;
  return {
    total,
    success,
    failed,
    unknown,
    successRate: denom > 0 ? success / denom : null,
  };
}

/**
 * 按分钟聚合成功率，供趋势图。
 *
 * 与 `readSuccessRate` 同源（都从明细表算），只是分桶。
 * 空桶不生成 0 值点：没有请求的分钟与"成功率为 0"是两件事，
 * 前者应该断线而不是掉到谷底。
 */
export async function readSuccessTimeline(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date }
): Promise<Array<{ minute: string; success: number; failed: number; successRate: number | null }>> {
  const rows = await db
    .select({
      minute: sql<string>`to_char(date_trunc('minute', ${requestLogs.startedAt}), 'YYYY-MM-DD"T"HH24:MI:00"Z"')`,
      success: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is true)::int`,
      failed: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is false)::int`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ))
    .groupBy(sql`date_trunc('minute', ${requestLogs.startedAt})`)
    .orderBy(sql`date_trunc('minute', ${requestLogs.startedAt})`);

  return rows.map((r) => {
    const s = Number(r.success);
    const f = Number(r.failed);
    const d = s + f;
    return { minute: r.minute, success: s, failed: f, successRate: d > 0 ? s / d : null };
  });
}

/**
 * 按**模型别名**聚合 token 消耗（D-67）。
 *
 * ── 为什么走明细表而不是分钟聚合表 ──
 * 聚合表有 `model`，但那是**真实模型名**，且失败请求根本不进聚合表
 * （`account_pk` / `key_pk` 是 NOT NULL，`all_failed` 时没有单一账户可归属）。
 * 而"这个别名花了多少"必须包含失败的尝试 —— 否则路由配错导致的
 * 反复失败会显示成零消耗，看起来像"没在用"。
 *
 * `model` 为 null 的行（D-54 之前的历史数据）归到 `(unknown)` 而不是丢弃：
 * 丢掉会让各行之和小于总量，而人对着两处数字对不上无从判断谁错了。
 */
export async function aggregateByAlias(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date },
): Promise<Array<{
  alias: string;
  requests: number;
  success: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
}>> {
  const rows = await db
    .select({
      alias: sql<string>`coalesce(${requestLogs.model}, '(unknown)')`,
      requests: sql<number>`count(*)::int`,
      success: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is true)::int`,
      failed: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is false)::int`,
      inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)::bigint`,
      outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)::bigint`,
      cachedTokens: sql<number>`coalesce(sum(${requestLogs.cachedTokens}), 0)::bigint`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ))
    .groupBy(sql`coalesce(${requestLogs.model}, '(unknown)')`)
    /** 按总 token 降序：消耗最多的排最前，这才是看这张表的目的 */
    .orderBy(sql`(coalesce(sum(${requestLogs.inputTokens}), 0) + coalesce(sum(${requestLogs.outputTokens}), 0)) desc`);

  return rows.map((r) => ({
    alias: String(r.alias),
    requests: Number(r.requests),
    success: Number(r.success),
    failed: Number(r.failed),
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
    cachedTokens: Number(r.cachedTokens),
  }));
}

/**
 * 按**客户端 Key** 聚合 token 消耗（D-67）。
 *
 * `clientKeyPk` 为 null 的行归到 `(未归属)`：`all_failed` 时请求还没
 * 落到具体 Key 上就失败了，或者历史数据没有这一列。
 * 与别名聚合同理，丢掉会让总数对不上。
 */
export async function aggregateByClientKey(
  db: Database,
  opts: { fromUtc: Date; toUtc: Date },
): Promise<Array<{
  clientKeyPk: string | null;
  requests: number;
  success: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
}>> {
  const rows = await db
    .select({
      clientKeyPk: requestLogs.clientKeyPk,
      requests: sql<number>`count(*)::int`,
      success: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is true)::int`,
      failed: sql<number>`count(*) filter (where ${requestLogs.isSuccess} is false)::int`,
      inputTokens: sql<number>`coalesce(sum(${requestLogs.inputTokens}), 0)::bigint`,
      outputTokens: sql<number>`coalesce(sum(${requestLogs.outputTokens}), 0)::bigint`,
    })
    .from(requestLogs)
    .where(and(
      gte(requestLogs.startedAt, opts.fromUtc),
      lt(requestLogs.startedAt, opts.toUtc),
    ))
    .groupBy(requestLogs.clientKeyPk)
    .orderBy(sql`(coalesce(sum(${requestLogs.inputTokens}), 0) + coalesce(sum(${requestLogs.outputTokens}), 0)) desc`);

  return rows.map((r) => ({
    clientKeyPk: r.clientKeyPk,
    requests: Number(r.requests),
    success: Number(r.success),
    failed: Number(r.failed),
    inputTokens: Number(r.inputTokens),
    outputTokens: Number(r.outputTokens),
  }));
}
