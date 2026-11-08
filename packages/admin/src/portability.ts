/**
 * 配置导入导出 · 计划与校验（FR-06）。
 *
 * 本文件只做纯函数：算「会变更什么」。**不碰数据库** ——
 * dry-run 只调这里，因此物理上不可能产生写入。
 *
 * 类型定义在 @airouter/storage 的 portability-types（理由见那个文件头）。
 */
import type { ExportBundle, ImportConflict, ImportPlan } from '@airouter/storage';

export type { ExportBundle, ImportPlan, ExportAccount, ExportAlias, ImportConflict } from '@airouter/storage';

/**
 * 明文禁令与断言在 storage 里实现（那里允许引用明文列名），
 * 这里只 re-export 给调用方，保持 admin 的公开 API 不变。
 */
export { assertNoSecrets, FORBIDDEN_EXPORT_KEYS } from '@airouter/storage';

/**
 * 校验并生成导入计划。**纯函数，不碰数据库**。
 *
 * 把"算计划"和"执行计划"彻底分开，是保证 dry-run 零写入的最简单办法：
 * dry-run 只调这个函数，物理上不可能写入。
 * 如果做成"一个函数带 dryRun 参数"，那个参数迟早会被传错。
 */
export function planImport(
  bundle: unknown,
  existing: {
    accountNames: string[];
    aliases: string[];
    providerTypes: string[];
  }
): { ok: true; plan: ImportPlan; bundle: ExportBundle } | { ok: false; error: string } {
  const b = bundle as Partial<ExportBundle> | null;

  if (!b || typeof b !== 'object') return { ok: false, error: 'bundle is not an object' };
  if (b.formatVersion !== 1) {
    return { ok: false, error: `unsupported formatVersion: ${String(b.formatVersion)}（期望 1）` };
  }
  if (!Array.isArray(b.accounts)) return { ok: false, error: 'accounts must be an array' };
  if (!Array.isArray(b.aliases)) return { ok: false, error: 'aliases must be an array' };

  const conflicts: ImportConflict[] = [];
  const skipped: ImportPlan['skipped'] = [];

  const existingAccounts = new Set(existing.accountNames);
  const existingAliases = new Set(existing.aliases);
  const existingTypes = new Set(existing.providerTypes);

  let activeAdd = 0;
  let disabledAdd = 0;

  for (const acc of b.accounts) {
    if (!acc || typeof acc.name !== 'string' || !acc.name.trim()) {
      skipped.push({ kind: 'account', key: '(空名称)', reason: 'name 缺失' });
      continue;
    }
    if (existingAccounts.has(acc.name)) {
      /**
       * 同名账户按「冲突」处理而不是覆盖。
       *
       * 覆盖是最危险的选择：导入方的配置可能比现有更旧，
       * 覆盖会把正在用的 base_url 改回去，而使用者以为只是"补几条配置"。
       */
      conflicts.push({
        kind: 'account',
        key: acc.name,
        reason: '同名账户已存在，导入不会覆盖（避免把正在用的配置改回旧值）',
      });
      continue;
    }
    if (acc.status === 'active') activeAdd += 1;
    else disabledAdd += 1;
  }

  let aliasesAdd = 0;
  let bindingsAdd = 0;
  for (const al of b.aliases) {
    if (!al || typeof al.alias !== 'string' || !al.alias.trim()) {
      skipped.push({ kind: 'alias', key: '(空别名)', reason: 'alias 缺失' });
      continue;
    }
    if (existingAliases.has(al.alias)) {
      conflicts.push({
        kind: 'alias',
        key: al.alias,
        reason: '同名别名已存在，导入不会覆盖其绑定关系',
      });
      continue;
    }
    aliasesAdd += 1;
    bindingsAdd += Array.isArray(al.bindings) ? al.bindings.length : 0;
  }

  let typesAdd = 0;
  for (const t of b.providerTypes ?? []) {
    if (!t || typeof t.typeKey !== 'string' || !t.typeKey.trim()) {
      skipped.push({ kind: 'provider_type', key: '(空 typeKey)', reason: 'typeKey 缺失' });
      continue;
    }
    if (existingTypes.has(t.typeKey)) {
      conflicts.push({
        kind: 'provider_type',
        key: t.typeKey,
        reason: '类型已存在，导入不会覆盖其策略配置',
      });
      continue;
    }
    typesAdd += 1;
  }

  const plan: ImportPlan = {
    accountsToAdd: { active: activeAdd, disabled: disabledAdd },
    aliasesToAdd: aliasesAdd,
    bindingsToAdd: bindingsAdd,
    providerTypesToAdd: typesAdd,
    conflicts,
    skipped,
    /**
     * 摘要文案与 PRD 验收条件逐字对应：
     * 「新增 5 active / 1 disabled / 冲突 0 / 跳过 0」
     */
    summary:
      `新增 ${activeAdd} active / ${disabledAdd} disabled / ` +
      `冲突 ${conflicts.length} / 跳过 ${skipped.length}`,
  };

  return { ok: true, plan, bundle: b as ExportBundle };
}

