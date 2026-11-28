/**
 * 供应商误停用的修复与自愈（D-66）。
 *
 * ── 缺陷现场 ──
 * 四个插件（astudio / autoclaw / codearts / loomy）都是 `enabled=true`、
 * 代码已加载、账号已登录，但对应供应商是 `disabled` —— 选路时整批跳过，
 * 表现是"模型调不通"，而界面上两处显示互相矛盾。
 *
 * 根因：`prepareEnableAccounts` 把 `status: 'active'` 塞进 `patchSupplier`，
 * 而 `accountPatch = accountInput.omit({ status: true }).partial()` ——
 * **status 被 schema 明确剔除**，zod 静默剥掉，一个字节都没写，也不报错。
 *
 * ── 这组用例钉三件事 ──
 *   ① 启用一个"供应商停用"的插件，供应商必须变成 active
 *   ② 自愈只在"插件已启用 + 代码已加载"时才动手，不碰其他情况
 *   ③ 覆盖安装/卸载刻意置的 disabled 不会被自愈抹掉（那是在撤销授权）
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  listPluginRegistry,
  truncateAllTables,
  type DatabaseHandle,
} from '@airouter/storage';
import { changeSupplierStatus, listSuppliers } from '@airouter/admin';
import { healSupplierStatusOfEnabledPlugins } from '../src/plugin-supplier-heal';
import { prepareEnableAccounts } from '../src/plugin-enable-accounts';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let H: DatabaseHandle;

beforeAll(async () => {
  H = createPgliteDatabase();
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(H.db, sqlText);
}, 60_000);

afterAll(async () => { await H.close(); });
beforeEach(async () => { await truncateAllTables(H.db); });

/** 建一条 plugin 类供应商（模拟"已存在、但被停用"的账户） */
async function makeDisabledSupplier(
  pluginId: string,
  opts: { status?: string; provider?: string; slot?: string } = {},
): Promise<{ accountPk: string }> {
  const { createSupplier } = await import('@airouter/admin');
  const created = await createSupplier(H.db, {
    name: `${pluginId}-acct`,
    providerType: `plugin:${pluginId}`,
    openaiBaseUrl: 'https://example.invalid',
  } as never);
  const { setAccountPluginProvider, setAccountPluginSlot } = await import('@airouter/storage');
  await setAccountPluginProvider(H.db, created.accountPk, opts.provider ?? pluginId);
  await setAccountPluginSlot(H.db, created.accountPk, opts.slot ?? 'slot-1');
  if ((opts.status ?? 'disabled') !== 'active') {
    await changeSupplierStatus(H.db, created.accountPk, { status: opts.status ?? 'disabled' });
  }
  return { accountPk: created.accountPk };
}

async function markEnabled(pluginId: string, enabled = true): Promise<void> {
  const { upsertPluginRegistry } = await import('@airouter/storage');
  await upsertPluginRegistry(H.db, {
    pluginId,
    version: '1.0.0',
    permissions: {
      readablePaths: [], allowedOutboundHosts: [],
      mayDecryptSecrets: false, mayReadSystemCredentials: false,
    },
    enabled,
    fingerprint: '0123456789abcdef',
    enabledAt: new Date(),
  });
}

describe('A. 启用插件应把供应商置回 active', () => {
  /**
   * 这条直接钉住根因：`status` 不能走 `patchSupplier`。
   *
   * 修复前这里会失败 —— 供应商停在 disabled，而启用接口返回 200，
   * 界面显示"已启用"，实际一条请求都发不出去。
   */
  it('复用一个停用的供应商账户时，启用后会变成 active', async () => {
    const { accountPk } = await makeDisabledSupplier('loomy', { provider: 'loomy' });
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === accountPk)?.status)
      .toBe('disabled');

    await prepareEnableAccounts({
      db: H.db,
      pluginId: 'loomy',
      providerType: 'plugin:loomy',
      isRuntime: true,
      baseUrl: 'https://example.invalid',
      protocol: 'openai_chat',
      authStyle: 'bearer',
      token: 'tok-12345678',
    });

    const after = (await listSuppliers(H.db)).find((s) => s.accountPk === accountPk);
    expect(after?.status).toBe('active');
  });

  it('已经是 active 的账户不受影响（不会多写一次留痕）', async () => {
    const { accountPk } = await makeDisabledSupplier('loomy', { provider: 'loomy', status: 'active' });
    await prepareEnableAccounts({
      db: H.db, pluginId: 'loomy', providerType: 'plugin:loomy', isRuntime: true,
      baseUrl: 'https://example.invalid', protocol: 'openai_chat', authStyle: 'bearer', token: 'tok-12345678',
    });
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === accountPk)?.status).toBe('active');
  });
});

describe('B. 自愈的边界', () => {
  it('已启用 + 代码已加载 + 供应商停用 → 置回 active', async () => {
    await markEnabled('astudio');
    const { accountPk } = await makeDisabledSupplier('astudio');

    const healed = await healSupplierStatusOfEnabledPlugins(H.db, ['astudio']);
    expect(healed).toBe(1);
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === accountPk)?.status).toBe('active');
  });

  /**
   * 代码没加载时不修。
   *
   * 置 active 会让选路选中一个投递必然失败的账号 —— 比停用更糟：
   * 停用是"这个号不用"，选中失败是"这个号用不了还把请求耗在它身上"。
   */
  it('代码未加载 → 不动', async () => {
    await markEnabled('astudio');
    const { accountPk } = await makeDisabledSupplier('astudio');

    const healed = await healSupplierStatusOfEnabledPlugins(H.db, []);
    expect(healed).toBe(0);
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === accountPk)?.status).toBe('disabled');
  });

  /**
   * 插件本身没有 enabled 授权（用户卸载/停用了）→ 不动。
   * 这一条保护的是"覆盖安装与卸载时刻意置的 disabled"，那是撤销授权。
   */
  it('插件未被授权启用 → 不动（保护卸载/覆盖安装的撤销语义）', async () => {
    await markEnabled('astudio', false);
    const { accountPk } = await makeDisabledSupplier('astudio');

    const healed = await healSupplierStatusOfEnabledPlugins(H.db, ['astudio']);
    expect(healed).toBe(0);
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === accountPk)?.status).toBe('disabled');
  });

  it('非 plugin 类供应商一概不碰', async () => {
    const { createSupplier } = await import('@airouter/admin');
    const created = await createSupplier(H.db, {
      name: 'openai-compatible', providerType: 'openai_compatible',
      openaiBaseUrl: 'https://example.invalid',
    } as never);
    await changeSupplierStatus(H.db, created.accountPk, { status: 'disabled' });
    await markEnabled('astudio');

    const healed = await healSupplierStatusOfEnabledPlugins(H.db, ['astudio']);
    expect(healed).toBe(0);
    expect((await listSuppliers(H.db)).find((s) => s.accountPk === created.accountPk)?.status)
      .toBe('disabled');
  });

  it('没有任何启用记录时直接返回 0（不做无谓查询）', async () => {
    await makeDisabledSupplier('astudio');
    expect(await healSupplierStatusOfEnabledPlugins(H.db, ['astudio'])).toBe(0);
    expect(await listPluginRegistry(H.db)).toHaveLength(0);
  });

  it('幂等：连跑两次，第二次修复 0 条', async () => {
    await markEnabled('loomy');
    await makeDisabledSupplier('loomy');
    expect(await healSupplierStatusOfEnabledPlugins(H.db, ['loomy'])).toBe(1);
    expect(await healSupplierStatusOfEnabledPlugins(H.db, ['loomy'])).toBe(0);
  });
});
