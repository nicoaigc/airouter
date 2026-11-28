/**
 * 目录刷新时插件续期回写的槽位归属。
 *
 * ── 现场（meoo 每天都要重新登录）──
 * meoo 的 `models()` 会取当前凭据，token 过期就自己续期并回调
 * `client.auth.set`。那个回调不带账号信息，宿主只从 pluginSlotContext 取槽位。
 * 目录刷新原本只给 `authFor` 传了账号槽位，却没有包调用上下文：
 * 用账号的 refresh token 换了新 token，结果写进 `default`；账号槽位里留下的
 * 是已经作废的一次性 refresh token，下次真实投递必定续期失败，只能重登。
 *
 * 这组用例钉死：读凭据、回写凭据必须是同一个槽位，三个入口都不例外。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_PLUGIN_SLOT,
  getPluginCredential,
  setAccountPluginProvider,
  setAccountPluginSlot,
  setPluginCredential,
} from '@airouter/storage';
import { addKey, createSupplier } from '@airouter/admin';
import type { RuntimePluginRegistry } from '@airouter/plugins';
import { bootstrapPluginCatalog } from '../src/plugin-catalog-bootstrap';
import { pluginSlotContext } from '../src/plugin-slot-context';
import { ADMIN, PLUGIN_SOURCE, createPluginFixture, type PluginFixture } from './plugin-fixture';

const WRITEBACK_ID = 'catalog-writeback';
const SLOT = 'acct-writeback-slot';
const REFRESH = '/api/v1/admin/model-catalog/refresh';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

/**
 * 真插件源码 + 一个 `models()` 钩子：拿到凭据就回写一份新 token。
 * 形状复刻 meoo：`provider.models` 是静态基线，`models()` 在其上增强。
 */
async function writeWritebackPlugin(): Promise<void> {
  const dir = join(F.root(), 'runtime', WRITEBACK_ID);
  await mkdir(dir, { recursive: true });
  const source = PLUGIN_SOURCE.replace(
    "  auth: {\n    provider: 'demo',",
    `  async models(provider, { auth } = {}) {
    if (auth?.type === 'oauth' && auth.access) {
      await client.auth.set('demo', {
        ...auth,
        access: 'access-from-models',
        refresh: 'refresh-from-models',
        expires: Date.now() + 3_600_000,
      });
    }
    return provider.models;
  },
  auth: {
    provider: 'demo',`,
  );
  expect(source).not.toBe(PLUGIN_SOURCE);
  await writeFile(join(dir, 'index.mjs'), source, 'utf8');
  const sha = createHash('sha256').update(source).digest('hex');
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id: WRITEBACK_ID,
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

async function pluginAccount(): Promise<string> {
  const acc = await createSupplier(F.db, {
    name: 'catalog-writeback-account',
    providerType: `plugin:${WRITEBACK_ID}`,
    openaiBaseUrl: 'https://account.example.cn',
  });
  await addKey(F.db, acc.accountPk, { secret: 'placeholder-key' });
  await setAccountPluginProvider(F.db, acc.accountPk, 'demo');
  await setAccountPluginSlot(F.db, acc.accountPk, SLOT);
  return acc.accountPk;
}

/** 账号凭据已过期、default 凭据有效：串号时两者的 access 会被对调 */
async function seedCredentials(): Promise<void> {
  await setPluginCredential(F.db, {
    pluginId: WRITEBACK_ID, provider: 'demo', slot: SLOT,
    accessToken: 'stale-access', refreshToken: 'refresh-acct',
    expiresAt: Date.now() - 1000,
  });
  await setPluginCredential(F.db, {
    pluginId: WRITEBACK_ID, provider: 'demo', slot: DEFAULT_PLUGIN_SLOT,
    accessToken: 'access-default-original', refreshToken: 'refresh-default',
    expiresAt: Date.now() + 3_600_000,
  });
}

describe('目录刷新：插件续期回写不串号', () => {
  it('手动刷新：新 token 落账号槽位，default 不被污染', async () => {
    await writeWritebackPlugin();
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set([WRITEBACK_ID]),
    });
    try {
      const accountPk = await pluginAccount();
      await seedCredentials();

      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      expect(r.statusCode).toBe(200);
      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === accountPk);
      expect(one.ok).toBe(true);

      const acct = await getPluginCredential(F.db, WRITEBACK_ID, 'demo', SLOT);
      expect(acct?.accessToken).toBe('access-from-models');
      expect(acct?.refreshToken).toBe('refresh-from-models');

      const orphan = await getPluginCredential(F.db, WRITEBACK_ID, 'demo', DEFAULT_PLUGIN_SLOT);
      expect(orphan?.accessToken).toBe('access-default-original');
      expect(orphan?.refreshToken).toBe('refresh-default');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('启用时建目录：报告调用与逐账户调用各自绑定对应槽位', async () => {
    const accountPk = await pluginAccount();
    await seedCredentials();
    const seen: string[] = [];
    const inst = {
      config(cfg: { provider: Record<string, unknown> }) {
        cfg.provider.demo = { name: 'Demo', models: { 'demo-fast': {} } };
      },
      models(provider: { models: Record<string, unknown> }) {
        seen.push(pluginSlotContext.getStore() ?? 'NONE');
        return provider.models;
      },
    };
    const registry = {
      get: () => ({ plugin: { perProvider: new Map([['demo', inst]]) } }),
    } as unknown as RuntimePluginRegistry;

    const result = await bootstrapPluginCatalog({
      db: F.db,
      pluginId: WRITEBACK_ID,
      runtimeRegistry: registry,
      providers: ['demo'],
      codeLoaded: true,
      isRuntime: true,
      declaredModelIds: [],
    });

    expect(result.catalogReady).toBe(true);
    /** 报告用 default、逐账户用账号自己的 slot；顺序也是这个 */
    expect(seen).toEqual([DEFAULT_PLUGIN_SLOT, SLOT]);
    /** 假的 models() 不回写，两次调用都不该凭空改动凭据 */
    expect((await getPluginCredential(F.db, WRITEBACK_ID, 'demo', SLOT))?.accessToken)
      .toBe('stale-access');
    expect((await getPluginCredential(F.db, WRITEBACK_ID, 'demo', DEFAULT_PLUGIN_SLOT))?.accessToken)
      .toBe('access-default-original');
    expect(accountPk).toBeTruthy();
  });
});
