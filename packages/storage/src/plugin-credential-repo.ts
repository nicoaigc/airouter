/**
 * 运行时插件凭据存取（D-31）。
 *
 * ── 这个文件的核心约束：凭据只能"进"，不能"出"到响应里 ──
 *
 * `getPluginCredential()` 返回的 access / refresh 是**明文**（与 D-17 同口径）。
 * 它只应该被两个地方调用：
 *
 *   1. 数据面投递前（把 access 交给插件的 fetch）
 *   2. 续期时（把 refresh 交给插件的 `auth.refresh`）
 *
 * 管理面读状态必须走 `describePluginCredential()` —— 它只回显
 * `hasAccess` / `expiresAt` / `accountId` 这类元数据。这个拆分不是洁癖：
 * 一个"顺手把整行返回给前端"的实现，会让 token 出现在浏览器、日志、
 * 开发者工具的 Network 面板里，而使用者完全不知道。
 */
import { and, eq } from 'drizzle-orm';
import { pluginCredentials } from './schema';
import type { Database } from './db';

/**
 * 单账号时代遗留数据的槽位名（D-37）。
 *
 * 迁移把已有的每一行凭据填成 `default`，账户行的 `plugin_slot` 留 null
 * （也按 default 解释）—— 于是升级后行为与升级前完全一致，
 * 不需要"迁移时猜该凭据属于哪个账户"这种不可靠的推断。
 */
export const DEFAULT_PLUGIN_SLOT = 'default';

/** 槽位 id 由服务端生成，形状收紧到 URL / SQL 都安全的短标识 */
export const PLUGIN_SLOT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** 完整凭据（含明文 token）。**不得直接返回给任何 API 响应** */
export interface PluginCredential {
  pluginId: string;
  provider: string;
  slot: string;
  accessToken: string;
  refreshToken: string | null;
  /** 绝对过期时刻（毫秒）。`null` 表示插件没给过期信息 */
  expiresAt: number | null;
  accountId: string | null;
  meta: Record<string, unknown> | null;
  updatedAt: Date;
}

/** 可安全外发的摘要（不含任何 token 片段） */
export interface PluginCredentialSummary {
  pluginId: string;
  provider: string;
  /** 账号槽位；`default` = 单账号时代的凭据 */
  slot: string;
  hasAccess: boolean;
  hasRefresh: boolean;
  expiresAt: string | null;
  /**
   * 已过期 / 未过期。`null` 表示没有过期信息，谈不上"是否过期"。
   *
   * ⚠️ 这是**静态时间点判定**，不代表"能不能用"：有 refresh token 的凭据
   * 到期后会在下次请求时自动续期（投递前 60s / 插件内 30min），界面须配合
   * `autoRenewable` 区分「过期但会自愈」与「过期且必须重登」。
   */
  expired: boolean | null;
  /**
   * 该凭据是否具备自愈能力：有 refresh token，下次投递会自动续期。
   *
   * ── 为什么单独给这个字段 ──
   * `expired=true` 本身是个**误导性**的信号：codearts 这类短命 token
   * 到期后只要 refresh token 还在，下一次请求会被宿主/插件静默续上，
   * 使用者什么都没做。若界面据此显示「已过期，请重新登录」，人就会去
   * 重复登录 —— 而华为云的 refresh token 是一次性的，重复登录反而把
   * 自己挤下线。存量 IDE 登录没有 refresh token，才是真的要重新登录。
   */
  autoRenewable: boolean;
  accountId: string | null;
  updatedAt: string;
}

export interface WritePluginCredentialInput {
  pluginId: string;
  provider: string;
  /** 省略时写 `default`（兼容所有单账号调用点） */
  slot?: string;
  accessToken: string;
  refreshToken?: string | null;
  expiresAt?: number | null;
  accountId?: string | null;
  meta?: Record<string, unknown> | null;
}

/** 早于这个时刻的"过期时间"一律视为无效值（0 / 负数 / 明显是假的过去时间） */
const EPOCH_FLOOR_MS = Date.UTC(2000, 0, 1);

/**
 * 归一化插件给的过期时刻（D-50）。
 *
 * ── 为什么必须有这一步 ──
 * 社区插件用 `expires: 0` 表达「**没有**固定过期时间」，这是约定俗成的哨兵值：
 * catpaw 三种登录方式全部 `expires: 0`（它压根没有 refresh 概念，每个请求
 * 重读桌面端 auth.json）；loomy 的手动粘贴分支也是 `expires: 0`。
 *
 * 而 `0` 若被当成真实时间戳，它等于 1970-01-01 —— **恒早于 now**。
 * 于是凭据一落库就被判定为「已过期」，投递时走到
 * `expired at 1970-01-01T00:00:00.000Z and could not be refreshed; log in again`。
 * 那条报错还特别伤人：使用者刚登录成功，界面却说他登录态过期了，
 * 而且"重新登录"根本解决不了 —— 再登一次还是 0。
 *
 * ── 为什么不只挡 0 ──
 * 除了 0，还有 `-1`（另一种"无过期"写法）和插件把秒当毫秒传的意外
 * （`1750000000` 是 2025 年，`1750000000000` 才是毫秒）。统一按
 * 「早于 2000 年的一律当没有」处理：真实 OAuth token 不可能在 2000 年前过期，
 * 而 2000 年这个下界足够宽松，不会误伤任何合法值。
 *
 * `null` 是"插件没给过期信息"的既有语义（见 `PluginCredential.expiresAt`），
 * 与"已过期"是两个不同的结论 —— 前者无法判断，后者是明确的否定。
 */
export function normalizeExpiresAt(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < EPOCH_FLOOR_MS) return null;
  return value;
}

/**
 * 读取完整凭据（含明文）。
 *
 * 找不到返回 `null` —— 调用方必须把它当"未登录"处理，
 * 而不是"用一个空 token 去试试"。后者会得到一个 401，
 * 然后被熔断记成"这个 Key 坏了"，把真正的原因（没登录）埋掉。
 */
export async function getPluginCredential(
  db: Database,
  pluginId: string,
  provider: string,
  slot: string = DEFAULT_PLUGIN_SLOT,
): Promise<PluginCredential | null> {
  const rows = await db
    .select()
    .from(pluginCredentials)
    .where(and(
      eq(pluginCredentials.pluginId, pluginId),
      eq(pluginCredentials.provider, provider),
      eq(pluginCredentials.slot, slot),
    ))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    pluginId: r.pluginId,
    provider: r.provider,
    slot: r.slot,
    accessToken: r.accessToken,
    refreshToken: r.refreshToken,
    /**
     * 读取也要归一化：**库里可能已经存着 0**。
     *
     * D-50 之前落库的行（catpaw 已被写成 `expires_at = 0`）不会因为
     * 写入侧加了归一化就自己变好 —— 那些行要等到使用者重新登录才会被
     * 覆盖。而"重新登录"正是被这个 bug 挡住的那件事。所以读取侧同样过一遍，
     * 让存量数据**立刻**恢复正常，不必等下一次登录。
     */
    expiresAt: normalizeExpiresAt(r.expiresAt),
    accountId: r.accountId,
    meta: (r.meta as Record<string, unknown> | null) ?? null,
    updatedAt: r.updatedAt,
  };
}

/**
 * 写入/覆盖凭据（按 pluginId + provider + slot 唯一键 upsert）。
 *
 * 「重新登录」和「新增账号登录」共用这个函数：前者传已有 slot（覆盖那一行），
 * 后者传新 slot（插入新行）。调用方**必须**先决定 slot，不能让这里猜。
 *
 * ── 为什么 refresh 是"有则更新、无则保留"而不是"没有就清空" ──
 * 插件续期时**通常**会返回新的 refresh，但并非总是（有些供应商只在
 * 登录时给一次）。若把"这次没返回 refresh"当成"refresh 没了"而清空，
 * 下一次过期就彻底无法续期 —— 一个字段的缺失被放大成"必须重新登录"。
 *
 * 显式登出请用 `clearPluginCredential()`，那是明确的意图表达。
 */
export async function setPluginCredential(
  db: Database,
  input: WritePluginCredentialInput,
): Promise<void> {
  const now = new Date();
  const values = {
    pluginId: input.pluginId,
    provider: input.provider,
    slot: input.slot ?? DEFAULT_PLUGIN_SLOT,
    accessToken: input.accessToken,
    refreshToken: input.refreshToken ?? null,
    /**
     * 归一化后再落库（D-50）。
     *
     * 这一步放在**写入**而不是只放在读取，是因为表里那个 `expires_at`
     * 会被多处直接读（摘要、过期判定、续期判断），逐处归一化必然漏掉一处；
     * 而写入只有一个入口（本函数），在这里收敛一次就够。
     */
    expiresAt: normalizeExpiresAt(input.expiresAt),
    accountId: input.accountId ?? null,
    meta: input.meta ?? null,
    updatedAt: now,
  };

  await db
    .insert(pluginCredentials)
    .values(values)
    .onConflictDoUpdate({
      target: [pluginCredentials.pluginId, pluginCredentials.provider, pluginCredentials.slot],
      set: {
        accessToken: values.accessToken,
        /**
         * 用 SQL 表达"只在有值时才覆盖"，而不是在 JS 里先查再写。
         *
         * 先查再写有竞态：两个并发请求同时续期时，后写的那个可能基于
         * 旧的 refresh 状态，把刚轮换出来的新 refresh 覆盖成旧的 ——
         * 而旧 refresh 已被上游作废，等于把账号登出了。
         */
        refreshToken: input.refreshToken
          ? values.refreshToken
          : pluginCredentials.refreshToken,
        expiresAt: values.expiresAt,
        accountId: values.accountId,
        meta: values.meta,
        updatedAt: values.updatedAt,
      },
    });
}

/** 显式登出：删掉整行。与"把 token 置空"不同，后者会让存在性判断变模糊 */
/**
 * 删凭据。
 *
 * `slot` 省略 = 清掉该 (plugin, provider) 下**全部账号**（卸载插件时用，
 * 一个账号都不能留）；传了 slot = 只登出那一个账号（D-37）。
 * 这个区分不能反：登出按钮若清全部，多账号下会"退一个、全掉线"。
 */
export async function clearPluginCredential(
  db: Database,
  pluginId: string,
  provider: string,
  slot?: string,
): Promise<number> {
  const cond = [
    eq(pluginCredentials.pluginId, pluginId),
    eq(pluginCredentials.provider, provider),
    ...(slot === undefined ? [] : [eq(pluginCredentials.slot, slot)]),
  ];
  const deleted = await db
    .delete(pluginCredentials)
    .where(and(...cond))
    .returning({ pk: pluginCredentials.credentialPk });
  return deleted.length;
}

/** 某插件下的全部 provider 凭据摘要（管理面状态用，不含 token） */
export async function listPluginCredentials(
  db: Database,
  pluginId: string,
): Promise<PluginCredentialSummary[]> {
  const rows = await db
    .select()
    .from(pluginCredentials)
    .where(eq(pluginCredentials.pluginId, pluginId));
  return rows.map(toSummary);
}

/** 全部插件凭据摘要（管理面总览用，不含 token） */
export async function listAllPluginCredentials(
  db: Database,
): Promise<PluginCredentialSummary[]> {
  const rows = await db.select().from(pluginCredentials);
  return rows.map(toSummary);
}

function toSummary(r: typeof pluginCredentials.$inferSelect): PluginCredentialSummary {
  /**
   * 摘要与完整读取走同一套归一化（D-50）。
   *
   * 少这一处就会自相矛盾：`getPluginCredential()` 认为"没有过期信息"、
   * 投递正常，而界面摘要显示 `expired: true`（因为它直接读了库里的 0）。
   * 使用者看到"已过期"却还能用，或者反过来 —— 两种都会把人带进死胡同。
   */
  const expiresAt = normalizeExpiresAt(r.expiresAt);
  return {
    pluginId: r.pluginId,
    provider: r.provider,
    slot: r.slot,
    hasAccess: r.accessToken.length > 0,
    hasRefresh: Boolean(r.refreshToken),
    expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    /**
     * 过期判定只在不缺信息时才给结论。
     *
     * 没有 `expiresAt` 时返回 `null` 而不是 `false`：把"不知道"说成
     * "没过期"会让排查方向整个错掉 —— 使用者会去查网络、查配额，
     * 而真实原因是 token 早就失效了但插件没告诉我们时间。
     */
    expired: expiresAt === null ? null : expiresAt <= Date.now(),
    /** 有 refresh token = 到期会自动续；这是与 `expired` 正交的能力判定 */
    autoRenewable: Boolean(r.refreshToken),
    accountId: r.accountId,
    updatedAt: r.updatedAt.toISOString(),
  };
}
