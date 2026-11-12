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
  deleteAccount,
  getPluginCredential,
  setAccountPluginProvider,
  setAccountPluginSlot,
  setPluginCredential,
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

/**
 * 该插件的账号行。
 *
 * 必须**现查**而不是缓存：这些用例中间会调 `ensurePluginAccounts` 写库，
 * 缓存一份会在第二次断言时给出过期结果 —— 而"补建没生效"正是要测的东西。
 */
async function pluginAccounts() {
  return (await listAccounts(F.db)).filter((a) => a.providerType === `plugin:${ID}`);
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

  it('孤儿凭据：有 token 但没有账号 → 按凭据的 provider/槽位补一个账号', async () => {
    /**
     * 现场：`autoclaw` 有 `plugin_credentials(autoclaw-cn, default)`，
     * 而 `accounts` 里一条 `plugin:autoclaw` 都没有。
     *
     * 这不是"少一条记录"那么轻：① 界面会报「0 个账号 · 已登录 0 个」，
     * 把使用者引去重新登录，而真实问题是没有账号；② 候选展开是
     * 「账户 + Key」粒度，没有账号 = 那份 token 一次也用不上。
     *
     * 账号是容器，凭据不能没有容器。
     */
    const m = await diskManifest();
    const providers = m.runtime?.providers ?? [];
    expect(providers.length).toBeGreaterThan(0);
    const provider = providers[0]!;

    /** 只写凭据，不建账号 —— 复刻那个孤儿状态 */
    await setPluginCredential(F.db, {
      pluginId: ID,
      provider,
      slot: 'default',
      accessToken: 'orphan-token',
      refreshToken: null,
      expiresAt: null,
      accountId: null,
      meta: null,
    });
    expect(await pluginAccounts()).toHaveLength(0);

    const created = await ensurePluginAccounts(F.db, ID, m);
    expect(created).toBe(1);

    const rows = await pluginAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pluginProvider).toBe(provider);
    expect(rows[0]?.pluginSlot).toBe('default');
    expect(rows[0]?.status).toBe('active');
  });

  it('already_loaded 这条捷径也必须补容器 —— 否则孤儿凭据永远修不好', async () => {
    /**
     * 真实故障：`autoclaw` 每次启动就已加载 → 每次都走 `already_loaded`
     * 那条捷径 → 而账号补齐只挂在"刚加载成功"的分支上 → 孤儿凭据永远不修。
     *
     * 表现：列表报「0 个账号 · 已登录 0 个」，使用者被引去重新登录，
     * 可凭据明明 `hasAccess=true`。真实问题是没有账号当容器。
     *
     * 所以这条用例不测"首次加载"，专测**已经加载好之后**再触发一次。
     */
    const { runtimePlugins } = await F.appWithPlugin();
    await authorize();
    const loader = makeLoader(runtimePlugins);

    /* 先让它真正加载一次；此时会按 provider 建出默认账号（既有行为） */
    expect((await loader.ensureLoaded(ID)).status).toBe('loaded');
    const initial = await pluginAccounts();
    expect(initial.length).toBeGreaterThan(0);

    /**
     * 复刻现场：**账号被删掉、凭据还在**。
     * autoclaw 就是这个状态 —— 早期版本删账户时没有清凭据，
     * 于是留下一份可用 token 却没有容器。
     */
    const m = await diskManifest();
    const provider = (m.runtime?.providers ?? [])[0]!;
    for (const a of initial) await deleteAccount(F.db, a.accountPk);
    expect(await pluginAccounts()).toHaveLength(0);

    await setPluginCredential(F.db, {
      pluginId: ID, provider, slot: 'default',
      accessToken: 'orphan', refreshToken: null, expiresAt: null, accountId: null, meta: null,
    });

    /* 再触发一次：这次一定走 already_loaded */
    const again = await loader.ensureLoaded(ID);
    expect(again.ok).toBe(true);
    expect(again.status).toBe('already_loaded');
    expect(again.accountsCreated).toBe(1);

    const rows = await pluginAccounts();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.pluginProvider).toBe(provider);
  });

  it('已有账号时不因凭据存在而重复补建（删除按钮不能是假的）', async () => {
    const m = await diskManifest();
    const provider = (m.runtime?.providers ?? [])[0]!;
    /* 先建一个 provider A 的账号，再给 provider B 写凭据 */
    const acc = await createAccount(F.db, {
      name: 'kept', providerType: `plugin:${ID}`, openaiBaseUrl: 'https://x.invalid',
    });
    await setAccountPluginProvider(F.db, acc!.accountPk, provider);
    await setAccountPluginSlot(F.db, acc!.accountPk, 'default');
    await setPluginCredential(F.db, {
      pluginId: ID, provider: 'other-provider', slot: 'default',
      accessToken: 't', refreshToken: null, expiresAt: null, accountId: null, meta: null,
    });

    const created = await ensurePluginAccounts(F.db, ID, m);
    /* 只补孤儿凭据那一个，不动已有账号 */
    expect(created).toBe(1);
    const rows = await pluginAccounts();
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.name === 'kept')).toBe(true);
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

/**
 * D-42 · 清单 provider 改名后，账户与凭据必须跟着对齐。
 *
 * ── 现场 ──
 * minimax 的清单从 `mini-max-code` 改成 `minimax-code`（D-40 修推断），
 * 但账户行仍写旧名。两个名字指向同一个通道，字符串却不同：
 *
 *   · 登录抽屉拿到 `initialProvider='mini-max-code'`，不在 `state.methods` 里
 *     → 兜底选 `minimax-code`；下拉框因 `initialProvider` 有值被锁定，无法纠正
 *   · 凭据写到 `(minimax-code, default)`
 *   · 账户视图读 `(mini-max-code, default)` → 永远读不到
 *
 * 表现为「登录走完了还是待登录」，而每一步都不报错。
 */
describe('D-42 · 清单 provider 改名后的对齐', () => {
  const OLD = 'mini-max-code';

  async function rewriteProviders(next: string[]): Promise<PluginManifest> {
    const path = join(runtimeRootOf(F.root()), ID, 'manifest.json');
    const raw = JSON.parse(await readFile(path, 'utf8')) as PluginManifest;
    const runtime = raw.runtime!;
    const nextManifest = { ...raw, runtime: { ...runtime, providers: next } };
    await writeFile(path, JSON.stringify(nextManifest, null, 2), 'utf8');
    return nextManifest as PluginManifest;
  }

  /** 建一个绑在 OLD 名下的账号 */
  async function accountBoundToOld(slot = 'default'): Promise<string> {
    const acc = await createAccount(F.db, {
      name: '旧名字账号', providerType: `plugin:${ID}`, openaiBaseUrl: 'https://x.invalid',
    });
    await addExternalKey(F.db, acc!.accountPk, '', 'plugin credential');
    await setAccountPluginProvider(F.db, acc!.accountPk, OLD);
    await setAccountPluginSlot(F.db, acc!.accountPk, slot);
    return acc!.accountPk;
  }

  it('账户 provider 是旧名 → 对齐到清单里的规范名（归一形态相同才改）', async () => {
    const manifest = await rewriteProviders(['minimax-code', 'minimax-code-global']);
    const pk = await accountBoundToOld();

    await ensurePluginAccounts(F.db, ID, manifest);

    const row = (await listAccounts(F.db)).find((a) => a.accountPk === pk)!;
    expect(row.pluginProvider).toBe('minimax-code');
  });

  it('凭据也一起搬过去 —— 只改账户不改凭据，仍然是取不到', async () => {
    const manifest = await rewriteProviders(['minimax-code']);
    const pk = await accountBoundToOld();
    await setPluginCredential(F.db, {
      pluginId: ID, provider: OLD, slot: 'default',
      accessToken: 'tok', refreshToken: 'ref', expiresAt: null, accountId: 'acc', meta: null,
    });

    await ensurePluginAccounts(F.db, ID, manifest);

    /* 旧名下已清空 */
    expect(await getPluginCredential(F.db, ID, OLD, 'default')).toBeNull();
    /* 新名下有完整的一份（refresh 也要跟过去，否则过期后无法续期） */
    const moved = await getPluginCredential(F.db, ID, 'minimax-code', 'default');
    expect(moved?.accessToken).toBe('tok');
    expect(moved?.refreshToken).toBe('ref');
    expect(moved?.accountId).toBe('acc');
    /* 账户与凭据现在指向同一个 (provider, slot) */
    const row = (await listAccounts(F.db)).find((a) => a.accountPk === pk)!;
    expect(row.pluginProvider).toBe('minimax-code');
  });

  it('国内/国际两个通道不会被互相对齐（归一形态不同）', async () => {
    const manifest = await rewriteProviders(['minimax-code', 'minimax-code-global']);
    const globalAcc = await createAccount(F.db, {
      name: '国际通道', providerType: `plugin:${ID}`, openaiBaseUrl: 'https://x.invalid',
    });
    await setAccountPluginProvider(F.db, globalAcc!.accountPk, 'minimax-code-global');
    await setAccountPluginSlot(F.db, globalAcc!.accountPk, 'default');

    await ensurePluginAccounts(F.db, ID, manifest);

    const row = (await listAccounts(F.db)).find((a) => a.accountPk === globalAcc!.accountPk)!;
    expect(row.pluginProvider).toBe('minimax-code-global');
  });

  it('名字根本不在清单里 → 不动（可能是插件换了 provider 列表，静默改写会抹掉配置）', async () => {
    const manifest = await rewriteProviders(['minimax-code']);
    const pk = await accountBoundToOld();
    await setAccountPluginProvider(F.db, pk, 'totally-unrelated');

    await ensurePluginAccounts(F.db, ID, manifest);

    const row = (await listAccounts(F.db)).find((a) => a.accountPk === pk)!;
    expect(row.pluginProvider).toBe('totally-unrelated');
  });
});
