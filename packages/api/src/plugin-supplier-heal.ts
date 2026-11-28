/**
 * 启动期自愈：插件已启用但供应商被停用（D-66）。
 *
 * ── 这个状态是怎么产生的 ──
 * 启用插件时 `prepareEnableAccounts` 想把账户置回 active，但它把
 * `status` 塞进了 `patchSupplier`，而 `accountPatch` schema 明确剔除了
 * `status`（启停是独立端点）—— zod 静默剥掉该字段，一个字节都没写，
 * 也不报错。于是：
 *
 *   · 启用插件 → `plugin_registry.enabled = true`，插件在跑
 *   · 供应商 → 仍停在安装/卸载时被置的 `disabled`
 *   · 选路 → 按供应商状态过滤，整批账号被跳过
 *
 * 界面上两处显示互相矛盾（插件"可用"、供应商"停用"），无从判断该信哪个。
 *
 * ── 为什么需要自愈而不是只修代码 ──
 * 修复只影响**今后**的启用动作。已经处在这个状态的账号不会自己好，
 * 而使用者重走一遍"停用再启用"未必想得到 —— 他看到的只是"模型调不通"。
 *
 * ── 自愈的边界必须严格 ──
 * 只在**以下三条同时成立**时才置 active：
 *
 *   ① `plugin_registry.enabled = true`（插件确实被授权启用）
 *   ② 该 pluginId 的代码**此刻已加载**（`codeLoaded`）—— 没加载就置 active，
 *      会让选路选中一个投递必然失败的账号，比停用更糟
 *   ③ 供应商当前是 `disabled`
 *
 * 反过来，**绝不能**把所有 plugin 类供应商一律置 active：
 * 覆盖安装与卸载都会刻意置 disabled（撤销授权），把那条语义抹掉
 * 等于让"我卸载了它还在发请求"重新成立。
 */
import { listPluginRegistry, type Database } from '@airouter/storage';
import { changeSupplierStatus, listSuppliers } from '@airouter/admin';

export interface SupplierStatusLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
}

/**
 * 把「已启用插件」名下被误停用的供应商置回 active。
 *
 * @param loadedIds 此刻代码真的在进程里的插件 id（`rtLoad.loaded`）。
 *                  只有启动装配处知道这个集合，所以由它传入。
 * @returns 修好的条数
 */
export async function healSupplierStatusOfEnabledPlugins(
  db: Database,
  loadedIds: readonly string[],
  log?: SupplierStatusLogger,
): Promise<number> {
  const loaded = new Set(loadedIds);
  const enabled = new Set(
    (await listPluginRegistry(db)).filter((r) => r.enabled).map((r) => r.pluginId),
  );
  if (enabled.size === 0) return 0;

  const suppliers = await listSuppliers(db);
  let healed = 0;
  const touched: string[] = [];

  for (const s of suppliers) {
    if (s.status !== 'disabled') continue;
    /** `providerType` 形如 `plugin:<id>`，取回 id 才能查授权与加载态 */
    const m = /^plugin:(.+)$/.exec(s.providerType);
    if (!m) continue;
    const pluginId = m[1]!;
    if (!enabled.has(pluginId)) continue;
    /**
     * 代码没加载时不修：此时置 active 会让选路选中一个投递必然失败的账号。
     * 而"插件已授权但代码没加载"本身是另一个状态（待重启），
     * 那个状态下供应商保持停用是对的 —— 等重启后自愈会再跑一次。
     */
    if (!loaded.has(pluginId)) continue;

    try {
      await changeSupplierStatus(db, s.accountPk, { status: 'active' });
      healed += 1;
      touched.push(`${s.providerType}/${s.name}`);
    } catch (err) {
      log?.warn(
        { accountPk: s.accountPk, pluginId, err: (err as Error).message },
        '[plugins] 供应商状态自愈失败（不影响启动）',
      );
    }
  }

  if (healed > 0) {
    log?.info(
      { healed, plugins: [...new Set(touched.map((t) => t.split('/')[0]))] },
      '[plugins] 已把「已启用插件名下被误停用」的供应商置回 active（D-66）',
    );
  }
  return healed;
}

/** 供测试与排障：判断某个插件在 `plugin_registry` 里是否 enabled */
export async function isPluginEnabledInDb(db: Database, pluginId: string): Promise<boolean> {
  const rows = await listPluginRegistry(db);
  return rows.some((r) => r.pluginId === pluginId && r.enabled);
}
