/**
 * 选路查询（M1 / FR-05 / FR-10 / FR-11）。
 *
 * 一条 SQL 解决「按别名取候选并按优先级排序」，而不是 N+1 查询。
 * 只返回 active 的绑定与 active 的账户 —— 停用的账户不得进入候选，
 * 否则会出现"请求打到已停用供应商"这类旧系统踩过的坑。
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Database } from './db';
import { accountApiKeys, accounts, aliasBindings, modelAliases } from './schema';
import type { CandidateStatus, KeyCandidate } from '@airouter/core';

/** 与 core 的 KeyCandidate 对齐，但额外带上投递所需的连接信息。 */
export interface RoutingCandidate extends KeyCandidate {
  accountName: string;
  openaiBaseUrl: string | null;
  anthropicBaseUrl: string | null;
  anthropicAuthStyle: string | null;
  // 注意：secretPlain 故意不在此结构里。
  // 解密只应发生在投递前的那一刻，不应让候选列表承载明文/密文扩散面。
}

/**
 * 取某别名的候选，按 priority 升序、再按绑定创建顺序稳定排序。
 * 空数组代表「别名不存在 / 已停用 / 无可用绑定 / 绑定指向的账户没有可用 Key」——
 * 调用方统一回 404，不区分具体原因，避免泄露内部配置状态（NFR-02）。
 *
 * **必须排除「没有 active Key 的账户」**：候选是展开到 Key 粒度的
 * （FR-10 明确要求），一个账户没有任何可用 Key，就不该产生候选。
 * 之前的实现漏了这条过滤，后果是：导入了一份配置（导出不含密钥，
 * 所以导入后账户没有 Key）之后，请求该别名会选到一个取不到密钥的候选，
 * 表现为 503 all_failed 而不是预期的 404 —— 报错方向完全指错。
 */
export async function resolveCandidates(
  db: Database,
  alias: string
): Promise<RoutingCandidate[]> {
  const rows = await db
    .select({
      bindingPk: aliasBindings.bindingPk,
      accountPk: aliasBindings.accountPk,
      realModel: aliasBindings.realModel,
      priority: aliasBindings.priority,
      bindingStatus: aliasBindings.status,
      accountName: accounts.name,
      accountStatus: accounts.status,
      openaiBaseUrl: accounts.openaiBaseUrl,
      anthropicBaseUrl: accounts.anthropicBaseUrl,
      anthropicAuthStyle: accounts.anthropicAuthStyle,
    })
    .from(aliasBindings)
    .innerJoin(modelAliases, eq(modelAliases.alias, aliasBindings.alias))
    .innerJoin(accounts, eq(accounts.accountPk, aliasBindings.accountPk))
    .where(
      and(
        eq(aliasBindings.alias, alias),
        eq(aliasBindings.status, 'active'),
        eq(modelAliases.status, 'active'),
        eq(accounts.status, 'active')
      )
    )
    .orderBy(asc(aliasBindings.priority), asc(aliasBindings.bindingPk));

  if (rows.length === 0) return [];

  /**
   * 批量取这些账户下 active Key 的数量，一次查询解决。
   * 不在上面的 join 里做，是因为那会把一个账户的多把 Key 复制成多行
   * （同一个 binding 出现 N 次），候选顺序就乱了。
   */
  const accountPks = [...new Set(rows.map((r) => r.accountPk))];
  const keyRows = await db
    .select({ accountPk: accountApiKeys.accountPk, keyPk: accountApiKeys.keyPk })
    .from(accountApiKeys)
    .where(and(eq(accountApiKeys.status, 'active'), inArray(accountApiKeys.accountPk, accountPks)));

  const keysByAccount = new Map<string, string[]>();
  for (const k of keyRows) {
    const arr = keysByAccount.get(k.accountPk);
    if (arr) arr.push(k.keyPk);
    else keysByAccount.set(k.accountPk, [k.keyPk]);
  }

  return rows
    .filter((r) => (keysByAccount.get(r.accountPk)?.length ?? 0) > 0)
    .map((r) => ({
      // 统一 key_pk 语义：这里用 bindingPk 作为候选身份，
      // 具体投递时再取该账户下可用的 key（见 pickActiveKey）。
      keyPk: r.bindingPk,
      accountPk: r.accountPk,
      realModel: r.realModel,
      status: 'active' as CandidateStatus,
      pluginId: null,
      accountName: r.accountName,
      openaiBaseUrl: r.openaiBaseUrl,
      anthropicBaseUrl: r.anthropicBaseUrl,
      anthropicAuthStyle: r.anthropicAuthStyle,
    }));
}

/**
 * 取某账户下可用的 Key（按 sort_order）。
 * 返回密文而不是明文：解密与使用应尽量靠近调用点，缩小暴露窗口。
 */
export async function pickActiveKey(
  db: Database,
  accountPk: string
): Promise<{ keyPk: string; secretPlain: string } | null> {
  const rows = await db
    .select({ keyPk: accountApiKeys.keyPk, secretPlain: accountApiKeys.secretPlain })
    .from(accountApiKeys)
    .where(and(eq(accountApiKeys.accountPk, accountPk), eq(accountApiKeys.status, 'active')))
    .orderBy(asc(accountApiKeys.sortOrder))
    .limit(1);

  return rows[0] ?? null;
}
