/**
 * 「到期能不能真的续期」的能力标记（canAutoRefresh）。
 *
 * ── 为什么必须单独测 ──
 * 凭据摘要的 `autoRenewable` 只说"库里有 refresh token"。把它当成
 * "会自动续期"会在插件没实现 auth.refresh 时骗人：投递走到
 * refresh_failed，使用者却被界面引导"等着就好"，错过重新登录。
 * 这里钉死两条都满足才算真的能续：token + 该 provider 的 refresh 钩子。
 *
 * ── 判定路径必须和运行时一致 ──
 * 按 provider 取 perProvider 实例，不回退到整包第一个实例 ——
 * refreshRuntimeAuth 也是这么取的。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setPluginCredential } from '@airouter/storage';
import {
  ADMIN, DEMO_PLUGIN_ID, PLUGIN_SOURCE,
  createPluginFixture, type PluginFixture,
} from './plugin-fixture';

const NO_REFRESH_ID = 'no-refresh';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

/** 写一个除 refresh 钩子外与 demo 完全相同的插件（方法改名即等价于没有钩子） */
async function writeNoRefreshPlugin(): Promise<void> {
  const dir = join(F.root(), 'runtime', NO_REFRESH_ID);
  await mkdir(dir, { recursive: true });
  const source = PLUGIN_SOURCE.replace(
    '    async refresh(auth) {',
    '    refreshDisabled(auth) {',
  );
  expect(source).not.toContain('async refresh(');
  await writeFile(join(dir, 'index.mjs'), source, 'utf8');

  const sha = createHash('sha256').update(source).digest('hex');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id: NO_REFRESH_ID,
    version: '1.0.0',
    protocols: ['openai_chat'],
    permissions: {
      readablePaths: [],
      allowedOutboundHosts: ['demo.example.com'],
      mayDecryptSecrets: false,
      mayReadSystemCredentials: false,
    },
    runtime: {
      kind: 'esm',
      entry: 'index.mjs',
      sha256: sha.slice(0, 16),
      providers: ['demo'],
      loginHints: ['手机验证码'],
    },
  }, null, 2), 'utf8');
}

type App = Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'];

/** 建账号并返回它的 slot —— 新建账号的槽位是随机生成的，凭据必须按它落库 */
async function makeAccount(app: App, pluginId: string): Promise<string> {
  const r = await app.inject({
    method: 'POST', url: `/api/v1/admin/plugins/${pluginId}/accounts`, headers: ADMIN,
    payload: { name: '续期能力测试号', provider: 'demo' },
  });
  expect(r.statusCode).toBe(200);
  return String(r.json().slot);
}

async function accountRow(app: App, pluginId: string) {
  const r = await app.inject({
    method: 'GET', url: `/api/v1/admin/plugins/${pluginId}/accounts`, headers: ADMIN,
  });
  expect(r.statusCode).toBe(200);
  const rows = r.json().data as Array<Record<string, unknown>>;
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

/** 写一份已过期的凭据（到期时间在过去，refresh token 按用例控制） */
async function seedExpired(
  pluginId: string,
  refreshToken: string | null,
  slot: string,
): Promise<void> {
  await setPluginCredential(F.db, {
    pluginId,
    provider: 'demo',
    slot,
    accessToken: 'access-token-demo',
    refreshToken,
    expiresAt: Date.now() - 1000,
  });
}

describe('账号视图的真实续期能力', () => {
  it('有 refresh token + 插件实现了 refresh → canAutoRefresh=true', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const slot = await makeAccount(app, DEMO_PLUGIN_ID);
      await seedExpired(DEMO_PLUGIN_ID, 'refresh-token-demo', slot);
      const row = await accountRow(app, DEMO_PLUGIN_ID);
      expect(row.expired).toBe(true);
      expect(row.autoRenewable).toBe(true);
      expect(row.canAutoRefresh).toBe(true);
    } finally { await app.close(); }
  });

  it('有 refresh token 但插件没实现 refresh → canAutoRefresh=false', async () => {
    await writeNoRefreshPlugin();
    const { app } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set([NO_REFRESH_ID]),
    });
    try {
      const slot = await makeAccount(app, NO_REFRESH_ID);
      await seedExpired(NO_REFRESH_ID, 'refresh-token-demo', slot);
      const row = await accountRow(app, NO_REFRESH_ID);
      /* token 还在，所以 autoRenewable 仍为 true —— 这正是坑所在 */
      expect(row.autoRenewable).toBe(true);
      expect(row.canAutoRefresh).toBe(false);
    } finally { await app.close(); }
  });

  it('插件有 refresh 但没有 refresh token → canAutoRefresh=false', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const slot = await makeAccount(app, DEMO_PLUGIN_ID);
      await seedExpired(DEMO_PLUGIN_ID, null, slot);
      const row = await accountRow(app, DEMO_PLUGIN_ID);
      expect(row.autoRenewable).toBe(false);
      expect(row.canAutoRefresh).toBe(false);
    } finally { await app.close(); }
  });

  it('插件未加载 → canAutoRefresh=false（能力未知时保守）', async () => {
    const { app } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const slot = await makeAccount(app, DEMO_PLUGIN_ID);
      await seedExpired(DEMO_PLUGIN_ID, 'refresh-token-demo', slot);
      expect((await accountRow(app, DEMO_PLUGIN_ID)).canAutoRefresh).toBe(false);
    } finally { await app.close(); }
  });

  it('凭据状态端点同源：也返回 canAutoRefresh（登录抽屉据此判定）', async () => {
    const { app } = await F.appWithPlugin();
    try {
      await seedExpired(DEMO_PLUGIN_ID, 'refresh-token-demo', 'default');
      const r = await app.inject({
        method: 'GET', url: '/api/v1/admin/plugin-credentials', headers: ADMIN,
      });
      expect(r.statusCode).toBe(200);
      const rows = r.json().data as Array<Record<string, unknown>>;
      const mine = rows.find((c) => c.provider === 'demo');
      expect(mine?.autoRenewable).toBe(true);
      expect(mine?.canAutoRefresh).toBe(true);
    } finally { await app.close(); }
  });
});
