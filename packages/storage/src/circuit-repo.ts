/**
 * 熔断管理面读模型：Key → 账户名 / 熔断策略。
 *
 * 从 admin-repo 拆出来是因为那份贴着 800 行门禁（NFR-12），
 * 而这两条查询是同一个用途：给熔断页与熔断器提供"Key 属于谁、按什么策略"。
 */
import { eq, inArray } from 'drizzle-orm';
import type { CircuitPolicyConfig } from '@airouter/core';
import type { Database } from './db';
import { accountApiKeys, accounts } from './schema';

/** 批量取 Key 归属账户（熔断页用）；只 join 名字与类型，绝不 select secretPlain。 */
export async function listKeyOwners(
  db: Database,
  keyPks: string[],
): Promise<Map<string, { accountName: string; providerType: string }>> {
  const out = new Map<string, { accountName: string; providerType: string }>();
  if (keyPks.length === 0) return out;
  const rows = await db.select({
    keyPk: accountApiKeys.keyPk,
    accountName: accounts.name,
    providerType: accounts.providerType,
  })
    .from(accountApiKeys)
    .innerJoin(accounts, eq(accounts.accountPk, accountApiKeys.accountPk))
    .where(inArray(accountApiKeys.keyPk, keyPks));
  for (const r of rows) {
    out.set(r.keyPk, { accountName: r.accountName, providerType: r.providerType });
  }
  return out;
}

/**
 * 加载所有 Key 的账户级熔断配置，供熔断器构建内存快照。
 *
 * 只返回**有配置**的 Key：没配的回退到全局默认策略，不需要在 Map 里占位。
 * 一次全表 join 而不是按 keyPk 逐条查 —— `decide()` 是同步热路径，
 * 策略必须在启动时一次性备好，不能到请求时再查库。
 */
export async function listCircuitPolicyByKey(
  db: Database,
): Promise<Map<string, CircuitPolicyConfig>> {
  const out = new Map<string, CircuitPolicyConfig>();
  const rows = await db
    .select({ keyPk: accountApiKeys.keyPk, circuitPolicy: accounts.circuitPolicy })
    .from(accountApiKeys)
    .innerJoin(accounts, eq(accounts.accountPk, accountApiKeys.accountPk));
  for (const r of rows) {
    if (r.circuitPolicy) out.set(r.keyPk, r.circuitPolicy);
  }
  return out;
}
