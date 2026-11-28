/**
 * 运行时插件凭据仓储（D-31）。
 *
 * 这里锁的是**"凭据只进不出"**与**"refresh 不能被无返回的续期抹掉"**。
 * 两条都属于"错了不会立刻报错、但会让账号在下一次过期时彻底登出"的类型，
 * 靠人工检查发现不了，只能靠断言。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  truncateAllTables,
  getPluginCredential,
  setPluginCredential,
  clearPluginCredential,
  listPluginCredentials,
  listAllPluginCredentials,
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

describe('A. 写入与读取', () => {
  it('写入后能读回完整凭据', async () => {
    await setPluginCredential(db, {
      pluginId: 'autoclaw',
      provider: 'autoclaw-cn',
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: 1_800_000_000_000,
      accountId: '138****8000',
      meta: { device_id: 'dev-1', uid: 'u-1' },
    });

    const c = await getPluginCredential(db, 'autoclaw', 'autoclaw-cn');
    expect(c).not.toBeNull();
    expect(c!.accessToken).toBe('at-1');
    expect(c!.refreshToken).toBe('rt-1');
    expect(c!.expiresAt).toBe(1_800_000_000_000);
    expect(c!.accountId).toBe('138****8000');
    /* meta 必须原样带回：AutoClaw 续期强依赖 device_id */
    expect(c!.meta).toEqual({ device_id: 'dev-1', uid: 'u-1' });
  });

  it('provider 不可互换：国内版与国际版是两份独立凭据', async () => {
    /**
     * 一个插件包可能声明多个 provider（AutoClaw 的 `autoclaw` 与
     * `autoclaw-cn`），它们是不同账号、不同 host、token 不能互替。
     * 唯一键必须包含 provider，否则登了国内就顶掉国际。
     */
    await setPluginCredential(db, {
      pluginId: 'autoclaw', provider: 'autoclaw', accessToken: 'global-at', updatedAt: undefined as never,
    } as never);
    await setPluginCredential(db, {
      pluginId: 'autoclaw', provider: 'autoclaw-cn', accessToken: 'cn-at', updatedAt: undefined as never,
    } as never);

    expect((await getPluginCredential(db, 'autoclaw', 'autoclaw'))!.accessToken).toBe('global-at');
    expect((await getPluginCredential(db, 'autoclaw', 'autoclaw-cn'))!.accessToken).toBe('cn-at');
  });

  it('同一 (plugin, provider) 重复写入是覆盖，不是新增行', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'v1',
    } as never);
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'v2',
    } as never);

    const all = await listAllPluginCredentials(db);
    expect(all).toHaveLength(1);
    expect((await getPluginCredential(db, 'p', 'pa'))!.accessToken).toBe('v2');
  });

  it('找不到时返回 null（调用方据此判"未登录"）', async () => {
    expect(await getPluginCredential(db, 'nope', 'nope')).toBeNull();
  });
});

describe('B. refresh 的"保留"语义', () => {
  it('续期没给新 refresh 时，旧值必须保留', async () => {
    /**
     * 插件续期常常只返回 access。若把"这次没返回 refresh"当成
     * "refresh 没了"而清空，下一次过期就彻底无法续期 ——
     * 一个字段的缺失被放大成"必须重新登录"。
     */
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'old-at', refreshToken: 'old-rt',
    } as never);

    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'new-at', refreshToken: null,
    } as never);

    const c = await getPluginCredential(db, 'p', 'pa');
    expect(c!.accessToken).toBe('new-at');
    expect(c!.refreshToken).toBe('old-rt');
  });

  it('给了新 refresh 时正常覆盖（旧 refresh 已被上游作废）', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at1', refreshToken: 'rt1',
    } as never);
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at2', refreshToken: 'rt2',
    } as never);

    const c = await getPluginCredential(db, 'p', 'pa');
    expect(c!.refreshToken).toBe('rt2');
  });
});

describe('C. 摘要不含任何 token', () => {
  it('listPluginCredentials 只回元数据，绝不带 token 片段', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa',
      accessToken: 'SECRET-ACCESS-TOKEN-VALUE',
      refreshToken: 'SECRET-REFRESH-TOKEN-VALUE',
      expiresAt: Date.now() + 3600_000,
      accountId: '138****8000',
    } as never);

    const list = await listPluginCredentials(db, 'p');
    expect(list).toHaveLength(1);

    const s = JSON.stringify(list);
    /**
     * 这条断言的价值：任何一个"顺手把整行返回"的改动，
     * 都会让 token 出现在浏览器、日志、Network 面板里，
     * 而使用者完全不知道。序列化后 grep 是最直接的守门方式。
     */
    expect(s).not.toContain('SECRET-ACCESS-TOKEN-VALUE');
    expect(s).not.toContain('SECRET-REFRESH-TOKEN-VALUE');
    expect(list[0]!.hasAccess).toBe(true);
    expect(list[0]!.hasRefresh).toBe(true);
    expect(list[0]!.accountId).toBe('138****8000');
  });

  it('没有 expiresAt 时 expired 是 null（"不知道"不等于"没过期"）', async () => {
    /**
     * 把"不知道"说成"没过期"会让排查方向整个错掉 ——
     * 使用者会去查网络、查配额，而真实原因是 token 早就失效了
     * 但插件没告诉我们时间。
     */
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at', expiresAt: null,
    } as never);

    const [s] = await listPluginCredentials(db, 'p');
    expect(s!.expiresAt).toBeNull();
    expect(s!.expired).toBeNull();
  });

  it('已过期时 expired 为 true', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at', expiresAt: Date.now() - 1000,
    } as never);
    const [s] = await listPluginCredentials(db, 'p');
    expect(s!.expired).toBe(true);
  });

  /**
   * `expired=true` 不等于"要重新登录"：有 refresh token 的凭据会在下次
   * 投递时自动续期。界面必须能拿到这个能力判定，否则会把人引去重复登录，
   * 而一次性 refresh token 被新登录挤掉，反而真的登出。
   */
  it('autoRenewable 只看有没有 refresh token，与 expired 正交', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'with-refresh', accessToken: 'at',
      refreshToken: 'rt', expiresAt: Date.now() - 1000,
    } as never);
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'without-refresh', accessToken: 'at',
      expiresAt: Date.now() - 1000,
    } as never);
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'future', accessToken: 'at',
      refreshToken: 'rt', expiresAt: Date.now() + 3600_000,
    } as never);

    const list = await listPluginCredentials(db, 'p');
    const byProvider = Object.fromEntries(list.map((c) => [c.provider, c]));
    expect(byProvider['with-refresh']!.expired).toBe(true);
    expect(byProvider['with-refresh']!.autoRenewable).toBe(true);
    expect(byProvider['without-refresh']!.expired).toBe(true);
    expect(byProvider['without-refresh']!.autoRenewable).toBe(false);
    expect(byProvider['future']!.expired).toBe(false);
    expect(byProvider['future']!.autoRenewable).toBe(true);
  });

  /**
   * ── D-50：`expires: 0` 是"没有过期时间"的哨兵值，不是 1970 年 ──
   *
   * 社区插件（catpaw 三种登录方式、loomy 的手动粘贴分支）都用
   * `expires: 0` 表达"这份凭据没有固定过期时刻"—— 它们根本没有 refresh
   * 概念，会话寿命由上游决定。若把 0 当真实时间戳，`0 <= Date.now()`
   * 恒成立，凭据一落库就被判"已过期"，投递时报：
   *
   *   credential for "catpaw" expired at 1970-01-01T00:00:00.000Z
   *   and could not be refreshed; log in again
   *
   * 而"重新登录"解决不了 —— 再登一次还是 0。这一条把那个死循环钉死。
   */
  it('expiresAt=0 归一化为 null（哨兵值不是 1970 年）', async () => {
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at', expiresAt: 0,
    } as never);

    const cred = await getPluginCredential(db, 'p', 'pa');
    expect(cred!.expiresAt).toBeNull();

    const [s] = await listPluginCredentials(db, 'p');
    expect(s!.expiresAt).toBeNull();
    /** 关键：不能是 true。null 表示"不知道"，true 表示"确定过期了" */
    expect(s!.expired).toBeNull();
  });

  it('负数与秒级误传同样归一化为 null', async () => {
    /**
     * 两种真实存在的变体：`-1`（另一种"无过期"写法）、以及插件把秒当毫秒
     * （`1750000000` 是 2025 年、`1750000000000` 才是毫秒）。
     * 后者若被当真，会算出一个 1970 年附近的时间，症状与 0 完全一样。
     */
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pneg', accessToken: 'at', expiresAt: -1,
    } as never);
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'psec', accessToken: 'at', expiresAt: 1_750_000_000,
    } as never);

    expect((await getPluginCredential(db, 'p', 'pneg'))!.expiresAt).toBeNull();
    expect((await getPluginCredential(db, 'p', 'psec'))!.expiresAt).toBeNull();
  });

  it('合法过期时间原样保留（归一化不能误伤真值）', async () => {
    const future = Date.now() + 3_600_000;
    await setPluginCredential(db, {
      pluginId: 'p', provider: 'pa', accessToken: 'at', expiresAt: future,
    } as never);
    const [s] = await listPluginCredentials(db, 'p');
    expect(s!.expiresAt).toBe(new Date(future).toISOString());
    expect(s!.expired).toBe(false);
  });

  /**
   * ── 存量脏数据必须能自愈 ──
   *
   * 写入侧归一化只能管**今后**写入的行。D-50 之前已经把 `expires_at = 0`
   * 写进库的那些（catpaw 就是），不会自己变好 —— 而它们要等重新登录
   * 才被覆盖，重新登录又正是被这个 bug 挡着的那件事。
   *
   * 所以绕过 `setPluginCredential` 直接写一条 0，断言读取路径照样
   * 归一化。这条是"读取侧也要守"的唯一证据。
   */
  it('库里已有的 expires_at=0 在读取时被纠正（存量自愈）', async () => {
    await db.execute(
      `insert into plugin_credentials
         (plugin_id, provider, slot, access_token, refresh_token, expires_at, account_id, meta, updated_at)
       values ('p', 'plegacy', 'default', 'at', null, 0, null, null, now())`,
    );

    const cred = await getPluginCredential(db, 'p', 'plegacy');
    expect(cred!.expiresAt).toBeNull();

    const row = (await listPluginCredentials(db, 'p')).find((x) => x.provider === 'plegacy');
    expect(row!.expiresAt).toBeNull();
    expect(row!.expired).toBeNull();
  });
});

describe('D. 登出', () => {
  it('clear 返回删除行数，且之后读不到', async () => {
    await setPluginCredential(db, { pluginId: 'p', provider: 'pa', accessToken: 'at' } as never);
    expect(await clearPluginCredential(db, 'p', 'pa')).toBe(1);
    expect(await getPluginCredential(db, 'p', 'pa')).toBeNull();
  });

  it('只删指定 provider，另一份不受影响', async () => {
    await setPluginCredential(db, { pluginId: 'p', provider: 'pa', accessToken: 'a' } as never);
    await setPluginCredential(db, { pluginId: 'p', provider: 'pb', accessToken: 'b' } as never);

    await clearPluginCredential(db, 'p', 'pa');
    expect(await getPluginCredential(db, 'p', 'pa')).toBeNull();
    expect((await getPluginCredential(db, 'p', 'pb'))!.accessToken).toBe('b');
  });

  it('删不存在的返回 0（而不是抛错）', async () => {
    expect(await clearPluginCredential(db, 'nope', 'nope')).toBe(0);
  });
});
