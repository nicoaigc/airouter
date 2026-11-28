/**
 * `authType` 存量补写（D-58）。
 *
 * 为什么这组用例重要：这条自愈会**改写已存在的凭据行**。
 * 判据错了的后果比"额度查不到"更严重 —— 把一个 OAuth 系插件标成 api 型，
 * 会让它的 `loader()` 拿错守卫分支。所以边界比主路径更值得钉：
 *   · 已有 authType 的行 → 一个字节都不能动
 *   · 没有 metadata 的行（OAuth 系正常形状）→ 不动
 *   · 有 metadata 且缺标记（旧版登录的 API-key 凭据）→ 补上
 *   · 跑第二次必须为 0（否则每次启动都白写一遍库）
 */
import { describe, expect, it, beforeAll, afterAll, beforeEach } from 'vitest';
import { fileURLToPath } from 'node:url';
import { backfillAuthType } from '../src/plugin-hot-load';
import {
  createPgliteDatabase,
  loadMigrationSql,
  runMigrations,
  truncateAllTables,
  setPluginCredential,
  getPluginCredential,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../../storage/drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await truncateAllTables(db);
});

/** 写一条凭据的便捷函数 */
async function seed(opts: {
  pluginId: string;
  provider?: string;
  slot?: string;
  token?: string;
  meta?: Record<string, unknown> | null;
}) {
  await setPluginCredential(db, {
    pluginId: opts.pluginId,
    provider: opts.provider ?? opts.pluginId,
    slot: opts.slot ?? 'default',
    accessToken: opts.token ?? 'tok',
    refreshToken: null,
    expiresAt: null,
    accountId: null,
    meta: opts.meta ?? null,
  });
}

describe('backfillAuthType', () => {
  it('旧版登录的 API-key 凭据（有 metadata、缺 authType）→ 补上 api', async () => {
    await seed({
      pluginId: 'astudio',
      slot: 's1',
      token: 'jwt-token',
      meta: { metadata: { session: { accountId: 'u1' } } },
    });

    expect(await backfillAuthType(db, 'astudio')).toBe(1);
    const after = await getPluginCredential(db, 'astudio', 'astudio', 's1');
    expect(after?.meta).toMatchObject({ authType: 'api' });
    /* 原有 metadata 必须留着 —— usage / checkin 靠它 */
    expect(after?.meta?.metadata).toEqual({ session: { accountId: 'u1' } });
    /* token 一个字节都不能变 */
    expect(after?.accessToken).toBe('jwt-token');
  });

  it('已有 authType 的行原样不动（无论值是什么）', async () => {
    await seed({ pluginId: 'p', slot: 'a', meta: { authType: 'api', metadata: { x: 1 } } });
    await seed({ pluginId: 'p', slot: 'b', meta: { authType: 'oauth', metadata: { x: 1 } } });

    expect(await backfillAuthType(db, 'p')).toBe(0);
    /* 'oauth' 不能被"修正"成 api */
    const b = await getPluginCredential(db, 'p', 'p', 'b');
    expect(b?.meta).toMatchObject({ authType: 'oauth' });
  });

  it('没有 metadata 的行不动（OAuth 系插件的正常形状）', async () => {
    await seed({
      pluginId: 'autoclaw',
      provider: 'autoclaw-cn',
      token: 'oauth-access',
      meta: { device_id: 'd1' },
    });

    expect(await backfillAuthType(db, 'autoclaw')).toBe(0);
    const after = await getPluginCredential(db, 'autoclaw', 'autoclaw-cn');
    expect(after?.meta).not.toHaveProperty('authType');
  });

  it('meta 为 null 的行不动，且不抛', async () => {
    await seed({ pluginId: 'x', meta: null });
    await expect(backfillAuthType(db, 'x')).resolves.toBe(0);
  });

  it('多槽位全补，且幂等（第二次为 0）', async () => {
    await seed({ pluginId: 'astudio', slot: 's1', meta: { metadata: { session: {} } } });
    await seed({ pluginId: 'astudio', slot: 's2', meta: { metadata: { session: {} } } });

    expect(await backfillAuthType(db, 'astudio')).toBe(2);
    /* 第二次必须什么都不做，否则每次启动都白写一遍库 */
    expect(await backfillAuthType(db, 'astudio')).toBe(0);
  });

  it('只动指定插件的行，不越界', async () => {
    await seed({ pluginId: 'astudio', meta: { metadata: { session: {} } } });
    await seed({ pluginId: 'other', meta: { metadata: { session: {} } } });

    expect(await backfillAuthType(db, 'astudio')).toBe(1);
    const other = await getPluginCredential(db, 'other', 'other');
    expect(other?.meta).not.toHaveProperty('authType');
  });
});
