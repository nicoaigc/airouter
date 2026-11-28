/**
 * 管理面仓储（M1 / FR-04 / FR-05）。
 *
 * 本文件是**唯一**允许触碰 `account_api_keys.secret_plain` 的地方
 * （`check:boundary` 会断言 api/admin/app/protocols/upstream 源码中不出现该字段）。
 * 这不是洁癖：明文一旦进业务层，就会顺着日志、错误体、调试打印扩散，
 * 而这类扩散是不可逆的（删不掉已经写进日志文件的内容）。
 *
 * 因此这里对外只给两种形状：
 *   - `AccountKeyView`：带 masked / fingerprint，**无明文**
 *   - `pickSecretForDelivery()`：投递前取明文，命名就写明用途
 */
import { and, asc, count, desc, eq, inArray, isNull, max } from 'drizzle-orm';
import { fingerprintSecret, maskSecret, type CircuitPolicyConfig } from '@airouter/core';
import type {
  AccountKeyView,
  BindingView,
  ClientKeyCreated,
  ClientKeyView,
} from '@airouter/contracts';
import type { Database } from './db';
import {
  accountApiKeys,
  accounts,
  aliasBindings,
  clientApiKeys,
  modelAliases,
  operationTraces,
  providerTypes,
} from './schema';

/* ── 通用：操作留痕 ───────────────────────────────────────── */

/**
 * 写操作留痕（v2.1 operation_traces 无 actor 维度）。
 *
 * target 只记 `类型:id`，**不记内容**：目标里可能是账户名，
 * 而账户名本身不敏感；但不记 request body，因为它可能含密钥。
 */
export async function recordOperation(
  db: Database,
  input: { action: string; target: string; result: 'ok' | 'denied' | 'failed'; atUtc?: Date }
): Promise<void> {
  await db.insert(operationTraces).values({
    action: input.action,
    target: input.target,
    result: input.result,
    atUtc: input.atUtc ?? new Date(),
  });
}

/** 读留痕，供运维查看与测试断言（管理面「操作记录」页的数据来源）。 */
export async function listOperationTraces(db: Database, limit = 200) {
  return db
    .select({
      tracePk: operationTraces.tracePk,
      action: operationTraces.action,
      target: operationTraces.target,
      result: operationTraces.result,
      atUtc: operationTraces.atUtc,
    })
    .from(operationTraces)
    .orderBy(desc(operationTraces.atUtc))
    .limit(limit);
}

/* ── 供应商类型 ───────────────────────────────────────────── */

export async function listProviderTypes(db: Database) {
  return db.select().from(providerTypes).orderBy(asc(providerTypes.typeKey));
}

export async function upsertProviderType(
  db: Database,
  input: {
    typeKey: string;
    strategyType: string;
    config?: Record<string, unknown>;
    builtIn?: boolean;
  }
) {
  const [row] = await db
    .insert(providerTypes)
    .values({
      typeKey: input.typeKey,
      strategyType: input.strategyType,
      config: input.config ?? null,
      builtIn: input.builtIn ?? false,
    })
    .onConflictDoUpdate({
      target: providerTypes.typeKey,
      // builtIn 只在插入时确定：内置类型不该被一次 upsert 变成"非内置"，
      // 否则后续"内置类型不可删"的规则会失效。
      set: { strategyType: input.strategyType, config: input.config ?? null },
    })
    .returning();
  return row ?? null;
}

export async function deleteProviderType(db: Database, typeKey: string): Promise<boolean> {
  const rows = await db
    .delete(providerTypes)
    .where(and(eq(providerTypes.typeKey, typeKey), eq(providerTypes.builtIn, false)))
    .returning({ k: providerTypes.typeKey });
  // 内置类型不动：删掉会让引用它的账户变成孤儿配置
  return rows.length > 0;
}

/* ── 账户 ─────────────────────────────────────────────────── */

export interface AccountRow {
  accountPk: string;
  name: string;
  providerType: string;
  openaiBaseUrl: string | null;
  anthropicBaseUrl: string | null;
  anthropicAuthStyle: string | null;
  anthropicStreamProtocol: string | null;
  /** 运行时插件 provider id（D-31）；非插件账户为 null */
  pluginProvider: string | null;
  /** 该账户使用的插件凭据槽位（D-37）；null 等价 default */
  pluginSlot: string | null;
  /** 账户级熔断策略；null = 用全局默认 */
  circuitPolicy: CircuitPolicyConfig | null;
  status: string;
  keyCount: number;
}

/**
 * 列表带 key 数量。
 *
 * 用关联子查询而不是 left join + group by：后者在同一账户多 Key 时
 * 会放大行数，一旦再叠上别的聚合就很容易算错（旧系统踩过）。
 */
/**
 * 列表带 active Key 数量。
 *
 * 这里**不用关联子查询**。原先的写法是：
 *   keyCount: sql`(select count(*) from account_api_keys
 *                  where account_pk = accounts.account_pk and status = 'active')`
 * 在 drizzle 的 sql 模板里，表引用会被渲染成带引号的标识符，
 * 而外层 accounts 的列引用与之在同一个模板里混用时会丢失关联条件 ——
 * 实际执行成了对全表的 count，于是每个账户都显示同一个数字。
 * 这个 bug 在真实浏览器里一眼可见（三个账户 Key 数全是 4），
 * 但单测里只断言了"字段存在"，没断言"值互不相同"，所以没抓到。
 *
 * 现在拆成两条查询：一条取账户，一条 group by 取计数，在内存里合并。
 * 账户规模是几十个（单人应用），两次查询完全可接受；
 * 换来的是 SQL 语义一眼可验，不依赖 ORM 的标识符渲染细节。
 */
export async function listAccounts(db: Database): Promise<AccountRow[]> {
  const rows = await db
    .select({
      accountPk: accounts.accountPk,
      name: accounts.name,
      providerType: accounts.providerType,
      openaiBaseUrl: accounts.openaiBaseUrl,
      anthropicBaseUrl: accounts.anthropicBaseUrl,
      anthropicAuthStyle: accounts.anthropicAuthStyle,
      anthropicStreamProtocol: accounts.anthropicStreamProtocol,
      pluginProvider: accounts.pluginProvider,
      pluginSlot: accounts.pluginSlot,
      circuitPolicy: accounts.circuitPolicy,
      status: accounts.status,
    })
    .from(accounts)
    .orderBy(asc(accounts.name));

  const counts = await db
    .select({
      accountPk: accountApiKeys.accountPk,
      n: count(),
    })
    .from(accountApiKeys)
    .where(eq(accountApiKeys.status, 'active'))
    .groupBy(accountApiKeys.accountPk);

  const byAccount = new Map(counts.map((c) => [c.accountPk, Number(c.n)]));

  return rows.map((r) => ({ ...r, keyCount: byAccount.get(r.accountPk) ?? 0 }));
}

export async function getAccount(db: Database, accountPk: string): Promise<AccountRow | null> {
  const all = await listAccounts(db);
  return all.find((r) => r.accountPk === accountPk) ?? null;
}

export async function createAccount(
  db: Database,
  input: {
    name: string;
    providerType: string;
    openaiBaseUrl?: string | null;
    anthropicBaseUrl?: string | null;
    anthropicAuthStyle?: string | null;
    anthropicStreamProtocol?: string | null;
    circuitPolicy?: CircuitPolicyConfig | null;
    status?: string;
  }
) {
  const [row] = await db
    .insert(accounts)
    .values({
      name: input.name,
      providerType: input.providerType,
      openaiBaseUrl: input.openaiBaseUrl ?? null,
      anthropicBaseUrl: input.anthropicBaseUrl ?? null,
      anthropicAuthStyle: input.anthropicAuthStyle ?? null,
      anthropicStreamProtocol: input.anthropicStreamProtocol ?? null,
      circuitPolicy: input.circuitPolicy ?? null,
      status: input.status ?? 'active',
    })
    .returning();
  return row ?? null;
}

/**
 * 设置账户所属的运行时插件 provider（D-31）。
 *
 * ── 为什么不塞进通用 `updateAccount` / `accountPatch` ──
 * 它是**机器字段**，不该出现在管理面可编辑的字段集里：使用者手填错了
 * 会让这个账户的请求被发到错误的 provider 通道（国内版/国际版是两个 host），
 * 而症状是"token 无效"，完全指不到真正的原因。
 *
 * 只有插件启用流程（plugin-routes）应该调它。
 */
export async function setAccountPluginProvider(
  db: Database,
  accountPk: string,
  pluginProvider: string | null,
): Promise<boolean> {
  const [row] = await db
    .update(accounts)
    .set({ pluginProvider })
    .where(eq(accounts.accountPk, accountPk))
    .returning({ accountPk: accounts.accountPk });
  return Boolean(row);
}

/**
 * 设置账户使用的插件凭据槽位（D-37）。
 *
 * 与 `setAccountPluginProvider` 同为机器字段：只允许插件管理端点写，
 * 不进通用 `updateAccount` 的可编辑字段集。手填错的后果是
 * "登录了 A 账号，请求却拿 B 账号的 token"，排查时极难定位。
 */
export async function setAccountPluginSlot(
  db: Database,
  accountPk: string,
  slot: string | null,
): Promise<boolean> {
  const [row] = await db
    .update(accounts)
    .set({ pluginSlot: slot })
    .where(eq(accounts.accountPk, accountPk))
    .returning({ accountPk: accounts.accountPk });
  return Boolean(row);
}

export async function updateAccount(
  db: Database,
  accountPk: string,
  patch: {
    name?: string;
    providerType?: string;
    openaiBaseUrl?: string | null;
    anthropicBaseUrl?: string | null;
    anthropicAuthStyle?: string | null;
    anthropicStreamProtocol?: string | null;
    circuitPolicy?: CircuitPolicyConfig | null;
  }
) {
  if (Object.keys(patch).length === 0) return getAccount(db, accountPk);
  const [row] = await db
    .update(accounts)
    .set(patch)
    .where(eq(accounts.accountPk, accountPk))
    .returning({ accountPk: accounts.accountPk });
  if (!row) return null;
  return getAccount(db, accountPk);
}

export async function setAccountStatus(
  db: Database,
  accountPk: string,
  nextStatus: string
): Promise<boolean> {
  const rows = await db
    .update(accounts)
    .set({ status: nextStatus })
    .where(eq(accounts.accountPk, accountPk))
    .returning({ k: accounts.accountPk });
  return rows.length > 0;
}

/**
 * 删账户。外键是 cascade，Key / 绑定 / 目录会一并消失（RV-15）。
 *
 * 返回受影响绑定数，让调用方能提示「这个账户还挂着 N 个别名绑定」——
 * 静默级联删除是最容易让人事后困惑的行为。
 */
export async function deleteAccount(
  db: Database,
  accountPk: string
): Promise<{ deleted: boolean; removedBindings: number }> {
  const bindings = await db
    .select({ n: count() })
    .from(aliasBindings)
    .where(eq(aliasBindings.accountPk, accountPk));
  const rows = await db
    .delete(accounts)
    .where(eq(accounts.accountPk, accountPk))
    .returning({ k: accounts.accountPk });
  return {
    deleted: rows.length > 0,
    removedBindings: Number(bindings[0]?.n ?? 0),
  };
}

/**
 * 某账户挂着的别名绑定数。
 *
 * 卸载插件时必须**前后各数一次**才能证明"绑定没被动过"（REQ-13）。
 * 只在卸载后数一次是不够的：那个值只能说明"现在有 N 条"，
 * 而使用者真正担心的是"我原有的绑定是不是被连带删了"——
 * 这是一个**差分**断言，只有一个数无法回答。
 */
export async function countAccountBindings(db: Database, accountPk: string): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(aliasBindings)
    .where(eq(aliasBindings.accountPk, accountPk));
  return Number(rows[0]?.n ?? 0);
}

/* ── 账户下的上游 Key ─────────────────────────────────────── */

/** 把库行转成对外视图：明文在此处被替换为掩码，永不外流。 */
function toKeyView(row: {
  keyPk: string;
  accountPk: string;
  secretPlain: string;
  alias: string | null;
  status: string;
  sortOrder: number;
  fingerprint: string;
}): AccountKeyView {
  return {
    keyPk: row.keyPk,
    accountPk: row.accountPk,
    masked: maskSecret(row.secretPlain),
    alias: row.alias,
    status: row.status,
    sortOrder: row.sortOrder,
    fingerprint: row.fingerprint,
  };
}

export async function listAccountKeys(db: Database, accountPk: string): Promise<AccountKeyView[]> {
  const rows = await db
    .select()
    .from(accountApiKeys)
    .where(eq(accountApiKeys.accountPk, accountPk))
    .orderBy(asc(accountApiKeys.sortOrder), asc(accountApiKeys.keyPk));
  return rows.map(toKeyView);
}

/**
 * 新增 Key。这是明文**唯一**的入库路径。
 *
 * 同一账户下重复登记同一把 Key 会被 fingerprint 挡住：
 * 重复不让它进库，是因为用量归因会因此分叉（同一个 Key 产生两条 usage 归属）。
 */
export async function createAccountKey(
  db: Database,
  accountPk: string,
  input: { secret: string; alias?: string | null; sortOrder?: number }
): Promise<{ ok: true; key: AccountKeyView } | { ok: false; reason: 'duplicate' }> {
  const fingerprint = fingerprintSecret(input.secret);

  const dup = await db
    .select({ keyPk: accountApiKeys.keyPk })
    .from(accountApiKeys)
    .where(
      and(eq(accountApiKeys.accountPk, accountPk), eq(accountApiKeys.fingerprint, fingerprint))
    )
    .limit(1);
  if (dup.length > 0) return { ok: false, reason: 'duplicate' };

  // 未指定顺序时排到末尾，避免所有 Key 都是 0 导致 order by 不稳定
  let sortOrder = input.sortOrder;
  if (sortOrder === undefined) {
    const m = await db
      .select({ m: max(accountApiKeys.sortOrder) })
      .from(accountApiKeys)
      .where(eq(accountApiKeys.accountPk, accountPk));
    sortOrder = (Number(m[0]?.m ?? 0) || 0) + 10;
  }

  const [row] = await db
    .insert(accountApiKeys)
    .values({
      accountPk,
      secretPlain: input.secret,
      alias: input.alias ?? null,
      status: 'active',
      sortOrder,
      fingerprint,
    })
    .returning();
  if (!row) throw new Error('insert returned no row');
  return { ok: true, key: toKeyView(row) };
}

export async function updateAccountKey(
  db: Database,
  keyPk: string,
  patch: { alias?: string | null; sortOrder?: number }
): Promise<AccountKeyView | null> {
  if (Object.keys(patch).length === 0) {
    const rows = await db.select().from(accountApiKeys).where(eq(accountApiKeys.keyPk, keyPk));
    return rows[0] ? toKeyView(rows[0]) : null;
  }
  const [row] = await db
    .update(accountApiKeys)
    .set(patch)
    .where(eq(accountApiKeys.keyPk, keyPk))
    .returning();
  return row ? toKeyView(row) : null;
}

/** 按 key_pk 单独取一条视图，用于启停后回传所属账户上下文。 */
export async function getAccountKey(
  db: Database,
  keyPk: string
): Promise<{ accountPk: string; key: AccountKeyView } | null> {
  const rows = await db.select().from(accountApiKeys).where(eq(accountApiKeys.keyPk, keyPk));
  const row = rows[0];
  if (!row) return null;
  return { accountPk: row.accountPk, key: toKeyView(row) };
}

export async function setAccountKeyStatus(
  db: Database,
  keyPk: string,
  nextStatus: string
): Promise<boolean> {
  const rows = await db
    .update(accountApiKeys)
    .set({ status: nextStatus })
    .where(eq(accountApiKeys.keyPk, keyPk))
    .returning({ k: accountApiKeys.keyPk });
  return rows.length > 0;
}

export async function deleteAccountKey(db: Database, keyPk: string): Promise<boolean> {
  const rows = await db
    .delete(accountApiKeys)
    .where(eq(accountApiKeys.keyPk, keyPk))
    .returning({ k: accountApiKeys.keyPk });
  return rows.length > 0;
}

/**
 * 投递前取明文。函数名里的 `ForDelivery` 是刻意的：
 * 调用点必须紧邻出站请求，不得缓存、不得放进任何会被序列化的结构。
 *
 * 与 routing-repo 的 `pickActiveKey` 的分工：
 * 那个按 sort_order 取第一条用于选路；这个按 key_pk 精确取，
 * 用于「已确定要走哪个 Key」之后再拿凭证。
 */
export async function pickSecretForDelivery(
  db: Database,
  keyPk: string
): Promise<{ accountPk: string; secret: string } | null> {
  const rows = await db
    .select({
      accountPk: accountApiKeys.accountPk,
      secretPlain: accountApiKeys.secretPlain,
      status: accountApiKeys.status,
    })
    .from(accountApiKeys)
    .where(eq(accountApiKeys.keyPk, keyPk))
    .limit(1);
  const row = rows[0];
  // 停用的 Key 即使被显式点到也不给：状态检查放在这里，
  // 避免调用方漏判（漏判的后果是打到已吊销的 Key 上，全量 401）
  if (!row || row.status !== 'active') return null;
  return { accountPk: row.accountPk, secret: row.secretPlain };
}

/* ── 模型别名与绑定 ───────────────────────────────────────── */

/**
 * 别名列表带 active 绑定数。与 listAccounts 同因同解：
 * 不用关联子查询（drizzle 的模板里会丢关联条件），改两条查询内存合并。
 */
export async function listAliases(db: Database) {
  const rows = await db
    .select({
      alias: modelAliases.alias,
      status: modelAliases.status,
    })
    .from(modelAliases)
    .orderBy(asc(modelAliases.alias));

  const counts = await db
    .select({ alias: aliasBindings.alias, n: count() })
    .from(aliasBindings)
    .where(eq(aliasBindings.status, 'active'))
    .groupBy(aliasBindings.alias);

  const byAlias = new Map(counts.map((c) => [c.alias, Number(c.n)]));
  return rows.map((r) => ({ ...r, bindingCount: byAlias.get(r.alias) ?? 0 }));
}

export async function upsertAlias(db: Database, alias: string, status = 'active') {
  const [row] = await db
    .insert(modelAliases)
    .values({ alias, status })
    .onConflictDoUpdate({ target: modelAliases.alias, set: { status } })
    .returning();
  return row ?? null;
}

export async function setAliasStatus(
  db: Database,
  alias: string,
  nextStatus: string
): Promise<boolean> {
  const rows = await db
    .update(modelAliases)
    .set({ status: nextStatus })
    .where(eq(modelAliases.alias, alias))
    .returning({ a: modelAliases.alias });
  return rows.length > 0;
}

/**
 * 删别名。绑定是 cascade，会一并消失。
 * 返回移除的绑定数，理由同 deleteAccount。
 */
export async function deleteAlias(
  db: Database,
  alias: string
): Promise<{ deleted: boolean; removedBindings: number }> {
  const bindings = await db
    .select({ n: count() })
    .from(aliasBindings)
    .where(eq(aliasBindings.alias, alias));
  const rows = await db
    .delete(modelAliases)
    .where(eq(modelAliases.alias, alias))
    .returning({ a: modelAliases.alias });
  return { deleted: rows.length > 0, removedBindings: Number(bindings[0]?.n ?? 0) };
}

export async function listBindings(db: Database, alias: string): Promise<BindingView[]> {
  const rows = await db
    .select({
      bindingPk: aliasBindings.bindingPk,
      alias: aliasBindings.alias,
      accountPk: aliasBindings.accountPk,
      accountName: accounts.name,
      realModel: aliasBindings.realModel,
      priority: aliasBindings.priority,
      status: aliasBindings.status,
    })
    .from(aliasBindings)
    .innerJoin(accounts, eq(accounts.accountPk, aliasBindings.accountPk))
    .where(eq(aliasBindings.alias, alias))
    .orderBy(asc(aliasBindings.priority), asc(aliasBindings.bindingPk));
  return rows;
}

/**
 * 新建绑定。
 *
 * 唯一键是 (alias, account_pk, real_model)：同一账户下重复绑同一个模型
 * 没有语义，两道防护都要有 —— 数据库唯一索引兜底，这里给可读的错误。
 */
export async function createBinding(
  db: Database,
  alias: string,
  input: { accountPk: string; realModel: string; priority?: number; status?: string }
): Promise<{ ok: true; binding: BindingView } | { ok: false; reason: 'duplicate' }> {
  const dup = await db
    .select({ k: aliasBindings.bindingPk })
    .from(aliasBindings)
    .where(
      and(
        eq(aliasBindings.alias, alias),
        eq(aliasBindings.accountPk, input.accountPk),
        eq(aliasBindings.realModel, input.realModel)
      )
    )
    .limit(1);
  if (dup.length > 0) return { ok: false, reason: 'duplicate' };

  let priority = input.priority;
  if (priority === undefined) {
    const m = await db
      .select({ m: max(aliasBindings.priority) })
      .from(aliasBindings)
      .where(eq(aliasBindings.alias, alias));
    priority = (Number(m[0]?.m ?? 0) || 0) + 10;
  }

  const [row] = await db
    .insert(aliasBindings)
    .values({
      alias,
      accountPk: input.accountPk,
      realModel: input.realModel,
      priority,
      status: input.status ?? 'active',
    })
    .returning({ bindingPk: aliasBindings.bindingPk });
  if (!row) throw new Error('insert returned no row');
  const all = await listBindings(db, alias);
  const created = all.find((b) => b.bindingPk === row.bindingPk);
  if (!created) throw new Error('binding vanished after insert');
  return { ok: true, binding: created };
}

export async function updateBinding(
  db: Database,
  bindingPk: string,
  patch: { realModel?: string; priority?: number }
): Promise<BindingView | null> {
  const [row] = await db
    .update(aliasBindings)
    .set(patch)
    .where(eq(aliasBindings.bindingPk, bindingPk))
    .returning({ alias: aliasBindings.alias });
  if (!row) return null;
  const all = await listBindings(db, row.alias);
  return all.find((b) => b.bindingPk === bindingPk) ?? null;
}

export async function setBindingStatus(
  db: Database,
  bindingPk: string,
  nextStatus: string
): Promise<boolean> {
  const rows = await db
    .update(aliasBindings)
    .set({ status: nextStatus })
    .where(eq(aliasBindings.bindingPk, bindingPk))
    .returning({ k: aliasBindings.bindingPk });
  return rows.length > 0;
}

export async function deleteBinding(db: Database, bindingPk: string): Promise<boolean> {
  const rows = await db
    .delete(aliasBindings)
    .where(eq(aliasBindings.bindingPk, bindingPk))
    .returning({ k: aliasBindings.bindingPk });
  return rows.length > 0;
}

/**
 * 整租重排：按传入数组下标重写 priority（10, 20, 30…）。
 *
 * 为什么不删了重建：binding_pk 会被 request_logs / stats 引用
 * （同一候选身份要能对上历史用量），重建会断掉这条链。
 *
 * 不在数组里的绑定保持原 priority —— 静默把它们排到已列项之后
 * 会让「只调了前三个」变成「后两个被降级」，属于隐性副作用。
 */
export async function reorderBindings(
  db: Database,
  alias: string,
  order: string[]
): Promise<BindingView[]> {
  const existing = await db
    .select({ bindingPk: aliasBindings.bindingPk })
    .from(aliasBindings)
    .where(and(eq(aliasBindings.alias, alias), inArray(aliasBindings.bindingPk, order)));
  const known = new Set(existing.map((r) => r.bindingPk));

  const updates = order
    .map((pk, idx) => ({ pk, priority: (idx + 1) * 10 }))
    .filter((u) => known.has(u.pk));

  for (const u of updates) {
    await db
      .update(aliasBindings)
      .set({ priority: u.priority })
      .where(and(eq(aliasBindings.bindingPk, u.pk), eq(aliasBindings.alias, alias)));
  }
  return listBindings(db, alias);
}

/* ── 客户端 Key ───────────────────────────────────────────── */

export async function listClientKeys(db: Database): Promise<ClientKeyView[]> {
  const rows = await db
    .select({
      clientKeyPk: clientApiKeys.clientKeyPk,
      name: clientApiKeys.name,
      status: clientApiKeys.status,
      scopes: clientApiKeys.scopes,
      /* D-61：列表直接给明文，供使用者随时复制；历史行为 null */
      secretPlain: clientApiKeys.secretPlain,
    })
    .from(clientApiKeys)
    .orderBy(desc(clientApiKeys.clientKeyPk));
  return rows;
}

/**
 * 创建客户端 Key：**同时**写哈希与明文（D-61）。
 *
 * 哈希继续承担鉴权（`findClientKeyByHash` 只按哈希查，唯一索引也在它上面）；
 * 明文只为"随时回看"。两者同源，不会出现"显示的 Key 与能用的 Key 不一致"——
 * 这一点很重要：若只存明文而鉴权仍靠哈希，任何一次写入遗漏都会变成
 * "列表里有个 Key，拿去用却 401"，那种不一致极难自查。
 */
export async function createClientKey(
  db: Database,
  input: { name: string; secretHash: string; secret: string; scopes?: string[]; status?: string }
): Promise<ClientKeyCreated> {
  const [row] = await db
    .insert(clientApiKeys)
    .values({
      name: input.name,
      secretHash: input.secretHash,
      secretPlain: input.secret,
      scopes: input.scopes ?? [],
      status: input.status ?? 'active',
    })
    .returning({
      clientKeyPk: clientApiKeys.clientKeyPk,
      name: clientApiKeys.name,
      status: clientApiKeys.status,
      scopes: clientApiKeys.scopes,
      secretPlain: clientApiKeys.secretPlain,
    });
  if (!row) throw new Error('insert returned no row');
  return { ...row, secret: input.secret };
}

/** 凭据校验用：按哈希查 active 的客户端 Key。**不返回哈希本身**。 */
export async function findClientKeyByHash(
  db: Database,
  secretHash: string
): Promise<{ clientKeyPk: string; name: string; status: string; scopes: string[] } | null> {
  const rows = await db
    .select({
      clientKeyPk: clientApiKeys.clientKeyPk,
      name: clientApiKeys.name,
      status: clientApiKeys.status,
      scopes: clientApiKeys.scopes,
    })
    .from(clientApiKeys)
    .where(and(eq(clientApiKeys.secretHash, secretHash), eq(clientApiKeys.status, 'active')))
    .limit(1);
  return rows[0] ?? null;
}

export async function setClientKeyStatus(
  db: Database,
  clientKeyPk: string,
  nextStatus: string
): Promise<boolean> {
  const rows = await db
    .update(clientApiKeys)
    .set({ status: nextStatus })
    .where(eq(clientApiKeys.clientKeyPk, clientKeyPk))
    .returning({ k: clientApiKeys.clientKeyPk });
  return rows.length > 0;
}

export async function deleteClientKey(db: Database, clientKeyPk: string): Promise<boolean> {
  const rows = await db
    .delete(clientApiKeys)
    .where(eq(clientApiKeys.clientKeyPk, clientKeyPk))
    .returning({ k: clientApiKeys.clientKeyPk });
  return rows.length > 0;
}

/** 供测试与运维排查：确认某账户下没有留下无主 Key。 */
export async function countOrphanKeys(db: Database): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(accountApiKeys)
    .leftJoin(accounts, eq(accounts.accountPk, accountApiKeys.accountPk))
    .where(isNull(accounts.accountPk));
  return Number(rows[0]?.n ?? 0);
}
