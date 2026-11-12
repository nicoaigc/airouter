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
  /** 已过期 / 未过期。`null` 表示没有过期信息，谈不上"是否过期" */
  expired: boolean | null;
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
    expiresAt: r.expiresAt,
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
    expiresAt: input.expiresAt ?? null,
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
  return {
    pluginId: r.pluginId,
    provider: r.provider,
    slot: r.slot,
    hasAccess: r.accessToken.length > 0,
    hasRefresh: Boolean(r.refreshToken),
    expiresAt: r.expiresAt === null ? null : new Date(r.expiresAt).toISOString(),
    /**
     * 过期判定只在不缺信息时才给结论。
     *
     * 没有 `expiresAt` 时返回 `null` 而不是 `false`：把"不知道"说成
     * "没过期"会让排查方向整个错掉 —— 使用者会去查网络、查配额，
     * 而真实原因是 token 早就失效了但插件没告诉我们时间。
     */
    expired: r.expiresAt === null ? null : r.expiresAt <= Date.now(),
    accountId: r.accountId,
    updatedAt: r.updatedAt.toISOString(),
  };
}
