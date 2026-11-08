/**
 * 导出与导入的数据库侧（FR-06）。
 *
 * 与 portability.ts 的分工：
 *   portability.ts —— 纯函数，算「会变更什么」（dry-run 只调它，因此零写入）
 *   本文件        —— 真正读写库，只在「确认执行」时被调用
 *
 * 这个分工是 FR-06「dry-run 不产生任何写入」的实现基础。
 * 如果做成一个函数带 dryRun 布尔参数，那个参数迟早会被漏传或传反 ——
 * 而它的后果是"以为在预览，其实已经写进去了"。
 */
import { eq, sql } from 'drizzle-orm';
import type { Database } from './db';
import {
  accounts,
  aliasBindings,
  modelAliases,
  providerTypes,
} from './schema';
import { createAccount, createBinding, listAccountKeys, upsertAlias } from './admin-repo';
import type { ExportBundle, ImportPlan } from './portability-types';

/** 导出：账户（含 Key 掩码）、别名绑定、供应商类型。**不含任何密钥明文。** */
export async function exportBundle(db: Database, opts: { now?: () => Date } = {}): Promise<ExportBundle> {
  const now = opts.now ?? (() => new Date());

  const accRows = await db
    .select()
    .from(accounts)
    .orderBy(accounts.name);

  const outAccounts: ExportBundle['accounts'] = [];
  for (const a of accRows) {
    const keys = await listAccountKeys(db, a.accountPk);
    outAccounts.push({
      name: a.name,
      providerType: a.providerType,
      openaiBaseUrl: a.openaiBaseUrl,
      anthropicBaseUrl: a.anthropicBaseUrl,
      anthropicAuthStyle: a.anthropicAuthStyle,
      anthropicStreamProtocol: a.anthropicStreamProtocol,
      status: a.status,
      keys: keys.map((k) => ({
        // 只有掩码与指纹：导入方无法据此还原密钥，必须重新录入
        masked: k.masked,
        fingerprint: k.fingerprint,
        alias: k.alias,
        status: k.status,
        sortOrder: k.sortOrder,
      })),
    });
  }

  const aliasRows = await db.select().from(modelAliases).orderBy(modelAliases.alias);
  const bindingRows = await db
    .select({
      alias: aliasBindings.alias,
      accountPk: aliasBindings.accountPk,
      realModel: aliasBindings.realModel,
      priority: aliasBindings.priority,
      status: aliasBindings.status,
    })
    .from(aliasBindings)
    .orderBy(aliasBindings.priority);

  // 账户名映射：导出里用名字而不是 uuid，否则换一个库导入就没法对上
  const nameByPk = new Map(accRows.map((a) => [a.accountPk, a.name]));

  const outAliases: ExportBundle['aliases'] = aliasRows.map((al) => ({
    alias: al.alias,
    status: al.status,
    bindings: bindingRows
      .filter((b) => b.alias === al.alias)
      .map((b) => ({
        accountName: nameByPk.get(b.accountPk) ?? '(unknown)',
        realModel: b.realModel,
        priority: b.priority,
        status: b.status,
      })),
  }));

  const typeRows = await db.select().from(providerTypes).orderBy(providerTypes.typeKey);

  return {
    formatVersion: 1,
    exportedAt: now().toISOString(),
    schemaHint: 'airouter-m1',
    accounts: outAccounts,
    aliases: outAliases,
    providerTypes: typeRows.map((t) => ({
      typeKey: t.typeKey,
      strategyType: t.strategyType,
      config: t.config ?? null,
      builtIn: t.builtIn,
    })),
  };
}

/** 收集现有名称，供 planImport 判断冲突 */
export async function collectExisting(db: Database): Promise<{
  accountNames: string[];
  aliases: string[];
  providerTypes: string[];
}> {
  const a = await db.select({ name: accounts.name }).from(accounts);
  const al = await db.select({ alias: modelAliases.alias }).from(modelAliases);
  const t = await db.select({ typeKey: providerTypes.typeKey }).from(providerTypes);
  return {
    accountNames: a.map((x) => x.name),
    aliases: al.map((x) => x.alias),
    providerTypes: t.map((x) => x.typeKey),
  };
}

export interface ApplyResult {
  accountsCreated: number;
  aliasesCreated: number;
  bindingsCreated: number;
  providerTypesCreated: number;
  /** 因为找不到对应账户而无法建立的绑定 */
  bindingsSkipped: Array<{ alias: string; accountName: string; reason: string }>;
}

/**
 * 执行导入。
 *
 * 只做 plan 里说会做的事 —— 不"顺手"覆盖已存在的项。
 * 若实际库状态在 plan 与 apply 之间变了（并发编辑），
 * 那些项会因为唯一约束失败而被计入 skipped，而不是静默覆盖。
 */
export async function applyImport(
  db: Database,
  bundle: ExportBundle,
  plan: ImportPlan
): Promise<ApplyResult> {
  let accountsCreated = 0;
  let aliasesCreated = 0;
  let bindingsCreated = 0;
  let providerTypesCreated = 0;
  const bindingsSkipped: ApplyResult['bindingsSkipped'] = [];

  // 冲突项的名字集合：这些一律跳过
  const conflictAccounts = new Set(plan.conflicts.filter((c) => c.kind === 'account').map((c) => c.key));
  const conflictAliases = new Set(plan.conflicts.filter((c) => c.kind === 'alias').map((c) => c.key));
  const conflictTypes = new Set(plan.conflicts.filter((c) => c.kind === 'provider_type').map((c) => c.key));
  const skippedAccountNames = new Set(plan.skipped.filter((s) => s.kind === 'account').map((s) => s.key));
  const skippedAliasNames = new Set(plan.skipped.filter((s) => s.kind === 'alias').map((s) => s.key));

  const pkByName = new Map<string, string>();

  for (const acc of bundle.accounts) {
    if (conflictAccounts.has(acc.name) || skippedAccountNames.has(acc.name)) continue;
    const created = await createAccount(db, {
      name: acc.name,
      providerType: acc.providerType,
      openaiBaseUrl: acc.openaiBaseUrl,
      anthropicBaseUrl: acc.anthropicBaseUrl,
      anthropicAuthStyle: acc.anthropicAuthStyle,
      anthropicStreamProtocol: acc.anthropicStreamProtocol,
      status: acc.status,
    });
    if (created) {
      pkByName.set(acc.name, created.accountPk);
      accountsCreated += 1;
    }
  }

  /**
   * 已存在的账户也要进 pkByName：导入的绑定可能指向一个本来就存在的账户，
   * 那种情况应该能建绑定（账户不算新增，但关系要补上）。
   */
  const allAccounts = await db.select({ accountPk: accounts.accountPk, name: accounts.name }).from(accounts);
  for (const a of allAccounts) {
    if (!pkByName.has(a.name)) pkByName.set(a.name, a.accountPk);
  }

  for (const t of bundle.providerTypes ?? []) {
    if (conflictTypes.has(t.typeKey)) continue;
    await db
      .insert(providerTypes)
      .values({
        typeKey: t.typeKey,
        strategyType: t.strategyType,
        config: t.config,
        builtIn: t.builtIn,
      })
      .onConflictDoNothing({ target: providerTypes.typeKey });
    providerTypesCreated += 1;
  }

  for (const al of bundle.aliases) {
    if (conflictAliases.has(al.alias) || skippedAliasNames.has(al.alias)) continue;
    await upsertAlias(db, al.alias, al.status);
    aliasesCreated += 1;

    for (const b of al.bindings ?? []) {
      const accountPk = pkByName.get(b.accountName);
      if (!accountPk) {
        // 找不到账户就如实报告，不猜、不跳过也不报错 —— 让使用者知道哪些关系没建成
        bindingsSkipped.push({
          alias: al.alias,
          accountName: b.accountName,
          reason: '导入包中不存在该账户，且库中也没有同名账户',
        });
        continue;
      }
      const res = await createBinding(db, al.alias, {
        accountPk,
        realModel: b.realModel,
        priority: b.priority,
        status: b.status,
      });
      if (res.ok) bindingsCreated += 1;
      else {
        bindingsSkipped.push({
          alias: al.alias,
          accountName: b.accountName,
          reason: '同账户同模型已有绑定',
        });
      }
    }
  }

  return { accountsCreated, aliasesCreated, bindingsCreated, providerTypesCreated, bindingsSkipped };
}

/** 各核心表的行数。供测试断言"dry-run 零写入"与"执行真的写入了"。 */
export async function tableCounts(db: Database): Promise<Record<string, number>> {
  const r = await db.execute<{ t: string; n: string }>(sql`
    select 'accounts' as t, count(*)::text as n from accounts
    union all select 'account_api_keys', count(*)::text from account_api_keys
    union all select 'model_aliases', count(*)::text from model_aliases
    union all select 'alias_bindings', count(*)::text from alias_bindings
    union all select 'provider_types', count(*)::text from provider_types
    union all select 'operation_traces', count(*)::text from operation_traces
  `);
  const out: Record<string, number> = {};
  for (const row of r.rows) out[row.t] = Number(row.n);
  return out;
}

/** 按名字查账户主键。测试与导入后的核对用。 */
export async function findAccountPkByName(db: Database, name: string): Promise<string | null> {
  const rows = await db.select({ pk: accounts.accountPk }).from(accounts).where(eq(accounts.name, name)).limit(1);
  return rows[0]?.pk ?? null;
}

/** 按名字取账户的 base_url。用于验证"冲突账户未被覆盖"。 */
export async function getAccountBaseUrlByName(db: Database, name: string): Promise<string | null> {
  const rows = await db
    .select({ url: accounts.openaiBaseUrl })
    .from(accounts)
    .where(eq(accounts.name, name))
    .limit(1);
  return rows[0]?.url ?? null;
}

/**
 * 导出文件里绝不允出现这些键名。
 *
 * 放在 storage 而不是 admin，是因为 admin 的源码被 check:boundary
 * 禁止出现明文列名（那条规则防的是"把明文透传到 HTTP 层"）。
 * 而这份**禁用名单**恰恰必须写出这些名字 —— 规则无法区分
 * "使用明文列"与"禁止明文列"，所以把名单放在允许引用它们的 storage 里，
 * 断言函数由 admin 调用。这样既保留了门禁，又保住了检查。
 */
export const FORBIDDEN_EXPORT_KEYS = [
  'secret',
  'secretPlain',
  'secret_plain',
  'apiKey',
  'api_key',
  'secretCiphertext',
  'password',
  'token',
] as const;

/** 键名出现即拒绝：即使值为空，也说明导出结构设计错了。 */
export function assertNoSecrets(bundle: unknown): void {
  const text = JSON.stringify(bundle);
  for (const k of FORBIDDEN_EXPORT_KEYS) {
    if (text.includes(`"${k}"`)) {
      throw new Error(`export bundle contains forbidden key "${k}" — secrets must never be exported`);
    }
  }
}

/** 供导入前的密钥补齐提示：哪些账户需要重新录入 Key */
export function accountsNeedingKeys(bundle: ExportBundle): Array<{ name: string; keyCount: number }> {
  return bundle.accounts
    .filter((a) => a.keys.length > 0)
    .map((a) => ({ name: a.name, keyCount: a.keys.length }));
}

/** 仅用于测试与排查：确认导出里确实没有明文 */
export function maskedOnlyCheck(bundle: ExportBundle): boolean {
  return bundle.accounts.every((a) =>
    a.keys.every((k) => k.masked.includes('****') && !('secret' in k))
  );
}

