/**
 * 插件授权源仓储（REQ-10 / T01 / T02）。
 *
 * ── 这组测试守的是本需求里唯一一处安全语义 ──
 * `resolveEnabledPluginIds` 必须是 **DB 覆盖 env**，绝不能是并集。
 * 并集下的完整事故链：
 *   界面点「停用」→ DB 写 `enabled=false` → 使用者以为执行权限已撤销
 *   → 重启 → env 里那行还在 → **插件又活了**
 * 而界面读库，会一直显示"已停用" —— 使用者没有任何办法从界面上发现
 * 这件事。所以这四条矩阵必须逐条断言，不能只测"能返回集合"。
 */
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  backfillPluginRegistry,
  createPgliteDatabase,
  deletePluginRegistry,
  listPluginRegistry,
  loadMigrationSql,
  resolveEnabledPluginIds,
  runMigrations,
  truncateAllTables,
  upsertPluginRegistry,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(handle.db, sqlText);
  db = handle.db;
}, 60_000);

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
});

const PERMS = {
  readablePaths: [],
  allowedOutboundHosts: ['demo.example.com'],
  mayDecryptSecrets: false,
  mayReadSystemCredentials: false,
};

async function row(id: string, enabled: boolean, fingerprint = 'abcdef0123456789'): Promise<void> {
  await upsertPluginRegistry(db, {
    pluginId: id,
    version: '1.0.0',
    permissions: PERMS,
    enabled,
    fingerprint,
    enabledAt: enabled ? new Date() : null,
  });
}

describe('A. 求解矩阵：DB 覆盖 env，绝不并集（PRD §3.3 四情形）', () => {
  it('情形1 · DB 有记录 enabled=true → 加载（env 列不列都一样）', async () => {
    await row('alpha', true);

    const withEnv = await resolveEnabledPluginIds(db, ['alpha']);
    expect([...withEnv.enabled]).toEqual(['alpha']);
    /* 库里有行，就不该进 backfill（那是"库里没有"才需要的事） */
    expect(withEnv.backfill).toEqual([]);
    expect(withEnv.shadowed).toEqual([]);

    const noEnv = await resolveEnabledPluginIds(db, []);
    expect([...noEnv.enabled]).toEqual(['alpha']);
  });

  it('情形2 · DB 有记录 enabled=false 且 env 列了 → **不加载**，并报 shadowed', async () => {
    /**
     * 这一条就是全部安全语义。若这里是并集，`enabled` 会包含 alpha，
     * 于是"界面停用 + env 残留 → 重启又活了"，而界面（读库）一直说已停用。
     */
    await row('beta', false);

    const r = await resolveEnabledPluginIds(db, ['beta']);
    expect(r.enabled.has('beta')).toBe(false);
    expect(r.shadowed).toEqual(['beta']);
    expect(r.backfill).toEqual([]);
  });

  it('情形3 · DB 无记录且 env 列了 → 采纳 + 待回填', async () => {
    const r = await resolveEnabledPluginIds(db, ['gamma']);
    expect([...r.enabled]).toEqual(['gamma']);
    expect(r.backfill).toEqual(['gamma']);
    expect(r.shadowed).toEqual([]);
  });

  it('情形4 · DB 无记录且 env 未列 → 不加载，什么都不报', async () => {
    const r = await resolveEnabledPluginIds(db, []);
    expect(r.enabled.size).toBe(0);
    expect(r.backfill).toEqual([]);
    expect(r.shadowed).toEqual([]);
  });

  it('混合场景：四种情形同时存在，各自归位（这条防"整体语义对、分支出错"）', async () => {
    await row('on', true);
    await row('off', false);

    const r = await resolveEnabledPluginIds(db, ['on', 'off', 'fresh']);
    expect([...r.enabled].sort()).toEqual(['fresh', 'on']);
    expect(r.backfill).toEqual(['fresh']);
    expect(r.shadowed).toEqual(['off']);
  });

  it('env 里重复/空串不产生重复 id（否则加载器会重复 import 同一份代码）', async () => {
    const r = await resolveEnabledPluginIds(db, ['dup', 'dup', '', 'dup']);
    expect([...r.enabled]).toEqual(['dup']);
    expect(r.backfill).toEqual(['dup']);
  });
});

describe('B. 回填：拿磁盘清单的真实值，不猜', () => {
  it('写入 version / permissions / fingerprint，并把 enabled 置 true', async () => {
    const n = await backfillPluginRegistry(db, [{
      id: 'delta',
      version: '2.5.0',
      permissions: PERMS,
      fingerprint: 'fedcba9876543210',
    }]);
    expect(n).toBe(1);

    const rows = await listPluginRegistry(db);
    expect(rows).toHaveLength(1);
    const r = rows[0]!;
    expect(r.pluginId).toBe('delta');
    expect(r.version).toBe('2.5.0');
    expect(r.enabled).toBe(true);
    expect(r.fingerprint).toBe('fedcba9876543210');
    /* enabled_at 必须写上：REQ-10 要求这一列为授权时刻 */
    expect(r.enabledAt).toBeInstanceOf(Date);
    expect(r.permissions).toMatchObject({ allowedOutboundHosts: ['demo.example.com'] });
  });

  it('已存在的行只更新版本信息，**不把 enabled=false 拉回 true**', async () => {
    /**
     * 回填是"补一行"而不是"强制改状态"。
     * 若覆盖成 true，会与刚发生的"界面停用"打架：使用者点了停用，
     * 并发的一次启动回填把它改回授权 —— 撤销凭空失效。
     */
    await row('epsilon', false, 'old-fingerprint');

    await backfillPluginRegistry(db, [{
      id: 'epsilon',
      version: '9.9.9',
      permissions: PERMS,
      fingerprint: 'new-fingerprint',
    }]);

    const r = (await listPluginRegistry(db)).find((x) => x.pluginId === 'epsilon')!;
    expect(r.enabled).toBe(false);
    expect(r.version).toBe('9.9.9');
    expect(r.fingerprint).toBe('new-fingerprint');
  });

  it('空数组是合法的 no-op（env 全都在库里的常态）', async () => {
    expect(await backfillPluginRegistry(db, [])).toBe(0);
    expect(await listPluginRegistry(db)).toEqual([]);
  });
});

describe('C. upsert / delete / list', () => {
  it('upsert 幂等：同 id 写两次只有一行，且值以最后一次为准', async () => {
    await row('zeta', true, 'aaaa');
    await row('zeta', false, 'bbbb');

    const rows = await listPluginRegistry(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.enabled).toBe(false);
    expect(rows[0]!.fingerprint).toBe('bbbb');
    /* 停用必须把 enabled_at 清空，否则"何时授权"会指向一次已撤销的授权 */
    expect(rows[0]!.enabledAt).toBeNull();
  });

  it('delete 返回受影响行数，删不存在的不报错只回 0', async () => {
    await row('eta', true);
    expect(await deletePluginRegistry(db, 'eta')).toBe(1);
    /* 重复删回 0：卸载是幂等的，第二次 DELETE 不该 500 */
    expect(await deletePluginRegistry(db, 'eta')).toBe(0);
  });

  it('list 空库返回空数组（不是 null）', async () => {
    expect(await listPluginRegistry(db)).toEqual([]);
  });
});
