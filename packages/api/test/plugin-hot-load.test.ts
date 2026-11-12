/**
 * D-38 回归：插件热加载、供应商只读、账户自愈补齐。
 *
 * ── 为什么单独一个文件 ──
 * 这三件事是同一条用户链路上的三个闸门：装完插件要能立刻用（热加载）、
 * 用了之后供应商页要能看到对应记录（账户补齐）、那条记录不能被手改坏
 * （只读）。分散到三个文件里，就没人能一眼看出"缺了哪一段使用者会卡住"。
 *
 * 重点不在"成功路径能跑"，而在**不该加载时绝不加载**：热加载意味着把
 * 第三方代码 import 进网关进程，一个只读 GET 若能绕过授权，就是 RCE。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRuntimePluginRegistry, type RuntimePluginRegistry } from '@airouter/plugins';
import { addExternalKey } from '@airouter/admin';
import {
  createAccount,
  listAccounts,
  setAccountPluginProvider,
  setAccountPluginSlot,
  upsertPluginRegistry,
  type Database,
} from '@airouter/storage';
import { ADMIN, DEMO_PLUGIN_ID, createPluginFixture, type PluginFixture } from './plugin-fixture';
import { createPluginHotLoader, ensurePluginAccounts } from '../src/plugin-hot-load';
import { readValidatedManifest, runtimeRootOf } from '../src/plugin-disk';
import type { PluginManifest } from '@airouter/contracts';

let F: PluginFixture;

beforeAll(async () => {
  F = await createPluginFixture();
}, 60_000);

afterAll(async () => {
  await F.dispose();
});

beforeEach(async () => {
  await F.reset();
});

const P = '/api/v1/admin';
const ID = DEMO_PLUGIN_ID;

async function diskManifest(): Promise<PluginManifest> {
  const r = await readValidatedManifest(runtimeRootOf(F.root()), ID);
  if (!r.ok) throw new Error(`fixture manifest broken: ${r.reason}`);
  return r.manifest;
}

/** 直接写授权行，模拟"使用者已在启用端点确认过这份代码" */
async function authorize(fingerprint?: string): Promise<void> {
  const m = await diskManifest();
  const pinned = (m.runtime?.sha256 ?? '').slice(0, 16);
  await upsertPluginRegistry(F.db, {
    pluginId: ID,
    version: m.version,
    permissions: m.permissions as unknown as Record<string, unknown>,
    enabled: true,
    fingerprint: fingerprint ?? pinned,
    enabledAt: new Date(),
  });
}

async function makeSupplier(db: Database, name: string, plugin: boolean): Promise<string> {
  const row = await createAccount(db, {
    name,
    providerType: plugin ? `plugin:${ID}` : 'openai_compatible',
    openaiBaseUrl: 'https://demo.example.com/v1',
  });
  if (!row) throw new Error('createAccount failed');
  await addExternalKey(db, row.accountPk, 'k', 'test');
  if (plugin) {
    await setAccountPluginProvider(db, row.accountPk, 'demo');
    await setAccountPluginSlot(db, row.accountPk, 'default');
  }
  return row.accountPk;
}

describe('H1. 热加载的安全边界', () => {
  it('未授权时，打开登录面板不会把插件 import 进进程', async () => {
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const res = await app.inject({
        method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.loaded).toBe(false);
      expect(body.hotLoad).toBe('not_authorized');
      expect(runtimePlugins.get(ID)?.plugin ?? null).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('已授权但启动未加载：打开登录面板即自愈加载，方法列表与 auth/start 当场可用', async () => {
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await authorize();
      const auth = await app.inject({
        method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN,
      });
      expect(auth.json().loaded).toBe(true);
      expect(auth.json().methods[0].methods.length).toBeGreaterThan(0);
      expect(runtimePlugins.get(ID)?.plugin).not.toBeNull();

      const start = await app.inject({
        method: 'POST', url: `${P}/plugins/${ID}/auth/start`, headers: ADMIN,
        payload: { provider: 'demo', methodIndex: 0, inputs: { phone: '13800138000' } },
      });
      expect(start.statusCode).toBe(200);
      expect(start.json().sessionId).toBeTruthy();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('重复请求不重复 import：插件实例引用保持不变', async () => {
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await authorize();
      await app.inject({ method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN });
      const first = runtimePlugins.get(ID)?.plugin;
      expect(first).not.toBeNull();
      await app.inject({ method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN });
      await app.inject({ method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN });
      expect(runtimePlugins.get(ID)?.plugin).toBe(first);
      expect(runtimePlugins.countLoaded()).toBe(1);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('授权指纹与磁盘清单不符时拒绝加载，并回出可诊断的原因', async () => {
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await authorize('0000000000000000');
      const auth = await app.inject({
        method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN,
      });
      expect(auth.json().loaded).toBe(false);
      expect(auth.json().hotLoad).toBe('fingerprint_mismatch');
      expect(String(auth.json().hotLoadReason)).toContain('哈希不一致');
      expect(runtimePlugins.get(ID)?.plugin ?? null).toBeNull();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('代码已驻留但授权指向新版文件：回 stale_code，绝不谎报已生效', async () => {
    /**
     * 覆盖安装的真实形态：进程里是旧代码，DB 钉的是新哈希。
     * 若这里回 already_loaded，启用接口会显示"已生效"而实际投递仍走旧代码。
     */
    const { app, runtimePlugins, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set([ID]),
    });
    try {
      expect(runtimePlugins.get(ID)?.plugin).not.toBeNull();
      await authorize('1111111111111111');
      const loader = createPluginHotLoader({
        db: F.db,
        runtimeRegistry: runtimePlugins,
        pluginDir: F.root(),
        host: { auth: { set: async () => {} } },
      });
      const r = await loader.ensureLoaded(ID);
      expect(r.ok).toBe(false);
      expect(r.status).toBe('stale_code');
      expect(r.reason).toContain('重启');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('GET /auth 不改动磁盘文件（只读请求不得有写副作用）', async () => {
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await authorize();
      const entry = join(F.root(), 'runtime', ID, 'index.mjs');
      const before = await readFile(entry);
      await app.inject({ method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN });
      expect(await readFile(entry)).toEqual(before);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('H2. 插件供应商记录只读（HTTP 层）', () => {
  it('编辑/启停/删除/新增 Key 全部 403，普通账户不受影响', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const pluginPk = await makeSupplier(F.db, 'plugin-acct', true);
      const plainPk = await makeSupplier(F.db, 'plain-acct', false);

      const blocked: Array<{ method: string; url: string; payload?: object }> = [
        { method: 'PATCH', url: `${P}/suppliers/${pluginPk}`, payload: { name: 'hacked' } },
        { method: 'POST', url: `${P}/suppliers/${pluginPk}/enable` },
        { method: 'POST', url: `${P}/suppliers/${pluginPk}/disable` },
        { method: 'DELETE', url: `${P}/suppliers/${pluginPk}` },
        { method: 'POST', url: `${P}/suppliers/${pluginPk}/keys`, payload: { secret: 'x' } },
      ];
      for (const call of blocked) {
        const res = await app.inject({
          method: call.method as 'PATCH', url: call.url, headers: ADMIN,
          ...(call.payload ? { payload: call.payload } : {}),
        });
        expect(res.statusCode, `${call.method} ${call.url}`).toBe(403);
        expect(res.json().error.code).toBe('forbidden');
        expect(res.json().error.details.reason).toBe('plugin_managed_readonly');
      }

      /* 查看仍是只读可用的 */
      const read = await app.inject({
        method: 'GET', url: `${P}/suppliers/${pluginPk}/keys`, headers: ADMIN,
      });
      expect(read.statusCode).toBe(200);

      /* 普通账户照常可改名 —— 守卫不能误伤 */
      const ok = await app.inject({
        method: 'PATCH', url: `${P}/suppliers/${plainPk}`, headers: ADMIN,
        payload: { name: 'renamed' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().name).toBe('renamed');

      /* 列表里带上托管标记所需的两列，前端才能判定只读 */
      const list = await app.inject({ method: 'GET', url: `${P}/suppliers`, headers: ADMIN });
      const row = (list.json() as Array<Record<string, unknown>>)
        .find((x) => x.accountPk === pluginPk);
      expect(row!.pluginProvider).toBe('demo');
      expect(row!.pluginSlot).toBe('default');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('不允许从供应商页手工新建 plugin:* 账户', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const res = await app.inject({
        method: 'POST', url: `${P}/suppliers`, headers: ADMIN,
        payload: {
          name: 'fake', providerType: `plugin:${ID}`,
          openaiBaseUrl: 'https://demo.example.com/v1',
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.details.reason).toBe('plugin_managed_readonly');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('插件账户下的 Key 也不能被改/启停/删除', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const pk = await makeSupplier(F.db, 'plugin-keys', true);
      const keys = await app.inject({
        method: 'GET', url: `${P}/suppliers/${pk}/keys`, headers: ADMIN,
      });
      const keyPk = (keys.json() as Array<{ keyPk: string }>)[0].keyPk;
      for (const call of [
        { method: 'PATCH', url: `${P}/keys/${keyPk}`, payload: { alias: 'x' } },
        { method: 'POST', url: `${P}/keys/${keyPk}/enable` },
        { method: 'POST', url: `${P}/keys/${keyPk}/disable` },
        { method: 'DELETE', url: `${P}/keys/${keyPk}` },
      ]) {
        const res = await app.inject({
          method: call.method as 'PATCH', url: call.url, headers: ADMIN,
          ...('payload' in call ? { payload: call.payload } : {}),
        });
        expect(res.statusCode, call.url).toBe(403);
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('H3. 供应商记录自愈补齐', () => {
  it('零账户时按声明的 provider 补建，重复调用不叠加', async () => {
    const m = await diskManifest();
    expect((await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`)).toHaveLength(0);

    const created = await ensurePluginAccounts(F.db, ID, m);
    /* fixture 只声明一个 provider */
    expect(created).toBe(1);
    const rows = (await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`);
    expect(rows).toHaveLength(1);
    expect(rows[0].pluginProvider).toBe('demo');
    expect(rows[0].pluginSlot).toBe('default');
    expect(rows[0].keyCount).toBe(1);

    expect(await ensurePluginAccounts(F.db, ID, m)).toBe(0);
    expect((await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`)).toHaveLength(1);
  });

  it('已有账号时不补齐，也不把使用者删掉的账号加回来', async () => {
    const m = await diskManifest();
    await makeSupplier(F.db, 'mine', true);
    expect(await ensurePluginAccounts(F.db, ID, m)).toBe(0);
    expect((await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`)).toHaveLength(1);
  });

  it('热加载成功会顺带补齐供应商记录（用户可见的"有记录"）', async () => {
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      await authorize();
      const res = await app.inject({
        method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN,
      });
      expect(res.json().loaded).toBe(true);
      const rows = (await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`);
      expect(rows).toHaveLength(1);
      const suppliers = await app.inject({ method: 'GET', url: `${P}/suppliers`, headers: ADMIN });
      expect((suppliers.json() as Array<Record<string, unknown>>)
        .some((x) => x.providerType === `plugin:${ID}`)).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('H4. 公开导出不泄漏实现细节', () => {
  it('热加载器不会把 token 或路径拼进返回结果', async () => {
    const registry = createRuntimePluginRegistry();
    const loader = createPluginHotLoader({
      db: F.db,
      runtimeRegistry: registry,
      pluginDir: F.root(),
      host: { auth: { set: async () => {} } },
    });
    const r = await loader.ensureLoaded('not-authorized-plugin');
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(F.root().replace(/\\/g, '\\\\'));
    expect(JSON.stringify(r)).not.toContain('access');
  });
});

/**
 * D-40 · 入口没变但声明的 provider 变了 —— 不能回 `already_loaded`。
 *
 * 现场：早期版本把 `MiniMaxCode` 切成 `mini-max-code`，修好推断逻辑后清单变成
 * `minimax-code`，入口文件一个字节没动。此时若回 `already_loaded`，
 * 进程里仍是按旧 provider 实例化的对象：`/auth` 的 `loaded=true`、
 * `loadError=null`，但 `methodsOf` 比对 `auth.provider === provider` 失败后
 * 返回空数组 —— 界面显示"这个 provider 不支持登录"，
 * 而真实原因是**清单与内存不是同一套 provider**。
 */
describe('H. 声明变更：provider 不一致时如实要求重启', () => {
  /**
   * 用**空**注册表起热加载器：夹具的 app 启动时已经把 demo 插件加载好了，
   * 拿它的注册表会一上来就 `already_loaded`，测不到"首次加载"这一段。
   */
  function makeLoader(_unused?: RuntimePluginRegistry) {
    return createPluginHotLoader({
      db: F.db,
      runtimeRegistry: createRuntimePluginRegistry(),
      pluginDir: F.root(),
      host: { auth: { set: async () => {} } },
    });
  }

  /** 把磁盘清单的 providers 改掉（模拟安装器重新推断后的结果） */
  async function rewriteProviders(next: string[]): Promise<void> {
    const path = join(runtimeRootOf(F.root()), ID, 'manifest.json');
    const raw = JSON.parse(await readFile(path, 'utf8')) as PluginManifest;
    const runtime = raw.runtime!;
    await writeFile(path, JSON.stringify({
      ...raw,
      runtime: { ...runtime, providers: next },
    }, null, 2), 'utf8');
  }

  it('内存 provider 与磁盘声明不同 → stale_code，且原因指明是 provider 而非文件', async () => {
    const { runtimePlugins } = await F.appWithPlugin();
    await authorize();
    const loader = makeLoader(runtimePlugins);
    const first = await loader.ensureLoaded(ID);
    expect(first.status).toBe('loaded');

    await rewriteProviders(['brand-new-provider']);
    const again = await loader.ensureLoaded(ID);
    expect(again.ok).toBe(false);
    expect(again.status).toBe('stale_code');
    expect(again.reason).toContain('provider');
    expect(again.reason).toContain('brand-new-provider');
    expect(again.reason).toContain('重启');
  });

  it('provider 一致时仍然回 already_loaded（不误报，避免每次请求都要求重启）', async () => {
    const { runtimePlugins } = await F.appWithPlugin();
    await authorize();
    const loader = makeLoader(runtimePlugins);
    expect((await loader.ensureLoaded(ID)).status).toBe('loaded');
    const again = await loader.ensureLoaded(ID);
    expect(again.ok).toBe(true);
    expect(again.status).toBe('already_loaded');
  });
});
