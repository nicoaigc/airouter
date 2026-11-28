/**
 * 插件凭据的后台自动续期。
 *
 * ── 钉住什么 ──
 * ① 不到过期就续（提前 10 分钟），不再依赖"先发一次请求"
 * ② 续期回写落在账号槽位，插件自己回写时不覆盖
 * ③ refresh token / meta / 过期时间都正确落库，失败只记不影响其他凭据
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  getPluginCredential,
  listOperationTraces,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import {
  DEFAULT_AUTO_REFRESH_AHEAD_MS,
  createPluginAutoRefreshScheduler,
  runPluginCredentialAutoRefresh,
} from '../src/plugin-auto-refresh';
import { pluginSlotContext } from '../src/plugin-slot-context';
import { createPluginFixture, type PluginFixture } from './plugin-fixture';

const PLUGIN = 'demo-runtime';
const PROVIDER = 'demo';
const SLOT = 'auto-refresh-slot';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

type RefreshFn = (auth: Record<string, unknown>) =>
  | Record<string, unknown>
  | undefined
  | Promise<Record<string, unknown> | undefined>;

function registryWith(refresh: RefreshFn): RuntimePluginRegistry {
  const inst = { auth: { refresh } };
  return {
    get: () => ({ plugin: { perProvider: new Map([[PROVIDER, inst]]) } }),
  } as unknown as RuntimePluginRegistry;
}

async function seed(opts: {
  db?: Database;
  expiresAt: number | null;
  refreshToken?: string | null;
  accessToken?: string;
  slot?: string;
}): Promise<void> {
  await setPluginCredential(F.db, {
    pluginId: PLUGIN,
    provider: PROVIDER,
    slot: opts.slot ?? SLOT,
    accessToken: opts.accessToken ?? 'old-access',
    refreshToken: opts.refreshToken === undefined ? 'old-refresh' : opts.refreshToken,
    expiresAt: opts.expiresAt,
    accountId: 'acct-1',
    meta: { authType: 'oauth', device_id: 'dev-1' },
  });
}

describe('后台自动续期', () => {
  it('临近到期就续：不需要任何请求，槽位正确、token 与 meta 都落库', async () => {
    const now = Date.now();
    await seed({ expiresAt: now + DEFAULT_AUTO_REFRESH_AHEAD_MS - 60_000 });
    let seenSlot = '';
    const registry = registryWith(async (auth) => {
      seenSlot = pluginSlotContext.getStore() ?? 'NONE';
      return {
        ...auth,
        access: 'auto-access',
        refresh: 'auto-refresh',
        expires: now + 3_600_000,
      };
    });

    const r = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r).toEqual({ checked: 1, refreshed: 1, failed: 0, skipped: 0 });
    expect(seenSlot).toBe(SLOT);

    const after = await getPluginCredential(F.db, PLUGIN, PROVIDER, SLOT);
    expect(after?.accessToken).toBe('auto-access');
    expect(after?.refreshToken).toBe('auto-refresh');
    expect(after?.expiresAt).toBe(now + 3_600_000);
    expect(after?.accountId).toBe('acct-1');
    expect(after?.meta).toMatchObject({ authType: 'oauth', device_id: 'dev-1' });

    /** 后台动作必须在留痕里可见，否则「到底跑没跑」无从查 */
    const traces = await listOperationTraces(F.db, 10);
    expect(traces).toHaveLength(1);
    expect(traces[0]?.action).toBe('plugin.credential.auto-refresh:ok');
    expect(traces[0]?.result).toBe('ok');
    expect(traces[0]?.target).toContain(`slot:${SLOT}`);
  });

  it('离到期还远 → 不续，凭据原样不动', async () => {
    const now = Date.now();
    await seed({ expiresAt: now + DEFAULT_AUTO_REFRESH_AHEAD_MS + 60_000 });
    let called = false;
    const registry = registryWith(async () => { called = true; return undefined; });

    const r = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r.refreshed).toBe(0);
    expect(r.skipped).toBe(1);
    expect(called).toBe(false);
    expect((await getPluginCredential(F.db, PLUGIN, PROVIDER, SLOT))?.accessToken).toBe('old-access');
  });

  it('没有 refresh token / 没有过期信息 → 跳过，不猜着续', async () => {
    const now = Date.now();
    await seed({ expiresAt: now + 1000, refreshToken: null });
    const registry = registryWith(async () => ({ access: 'should-not-happen' }));
    const r = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r.skipped).toBe(1);

    await seed({ expiresAt: null, slot: 'no-expiry' });
    const r2 = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r2.skipped).toBe(2);
    expect((await getPluginCredential(F.db, PLUGIN, PROVIDER, 'no-expiry'))?.accessToken)
      .toBe('old-access');
  });

  it('插件 refresh 抛错 → 只记 failed，凭据不被破坏', async () => {
    const now = Date.now();
    await seed({ expiresAt: now - 1000 });
    const registry = registryWith(async () => { throw new Error('upstream 500'); });

    const r = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r).toEqual({ checked: 1, refreshed: 0, failed: 1, skipped: 0 });
    const after = await getPluginCredential(F.db, PLUGIN, PROVIDER, SLOT);
    expect(after?.accessToken).toBe('old-access');
    expect(after?.refreshToken).toBe('old-refresh');

    const traces = await listOperationTraces(F.db, 10);
    expect(traces).toHaveLength(1);
    expect(traces[0]?.action).toBe('plugin.credential.auto-refresh:failed');
    expect(traces[0]?.result).toBe('failed');
  });

  it('插件 refresh 自己落过库 → 尊重插件写的结果，不拿返回值覆盖', async () => {
    const now = Date.now();
    await seed({ expiresAt: now - 1000 });
    const registry = registryWith(async () => {
      /** 复刻 meoo：refresh 钩子内部自己 client.auth.set 写凭据 */
      await new Promise((resolve) => setTimeout(resolve, 5));
      await setPluginCredential(F.db, {
        pluginId: PLUGIN, provider: PROVIDER, slot: SLOT,
        accessToken: 'plugin-wrote-this', refreshToken: 'plugin-refresh',
        expiresAt: now + 3_600_000, meta: { authType: 'oauth', device_id: 'dev-1' },
      });
      return { access: 'stale-return-value', refresh: 'stale-refresh' };
    });

    const r = await runPluginCredentialAutoRefresh({ db: F.db, registry, now: () => now });
    expect(r.refreshed).toBe(1);
    const after = await getPluginCredential(F.db, PLUGIN, PROVIDER, SLOT);
    expect(after?.accessToken).toBe('plugin-wrote-this');
    expect(after?.refreshToken).toBe('plugin-refresh');
  });

  it('调度器：启动后跑一轮，stop 后不再跑', async () => {
    const now = Date.now();
    await seed({ expiresAt: now - 1000 });
    const registry = registryWith(async (auth) => ({
      ...auth, access: 'scheduled-access', expires: now + 3_600_000,
    }));
    const scheduler = createPluginAutoRefreshScheduler({
      db: F.db, registry, now: () => now,
      initialDelayMs: 0, intervalMs: 60_000,
    });
    scheduler.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scheduler.runs()).toBe(1);
    expect((await getPluginCredential(F.db, PLUGIN, PROVIDER, SLOT))?.accessToken)
      .toBe('scheduled-access');

    scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(scheduler.runs()).toBe(1);
  });
});
