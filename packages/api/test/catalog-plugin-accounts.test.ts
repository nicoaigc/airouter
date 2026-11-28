/**
 * 插件账户的模型目录（D-45）。
 *
 * ── 现场 ──
 * 「立即刷新」对每个账户都拼 `/v1/models` 发请求，而插件账户的 base_url
 * 是安装器从 `allowedOutboundHosts[0]` 推出的**占位地址**：
 *
 * ```text
 * 我的 MiniMax 国内号
 *   openaiBaseUrl = https://account.minimax.cn    ← 账户站点
 *   GET https://account.minimax.cn/v1/models → 404
 * ```
 *
 * 于是「刷新全部」在插件账户上无一例外失败，错误码 `http_error` / 404 ——
 * 看起来像上游不支持该端点，真实原因是**问错了对象**。
 *
 * 插件本来就有权威的模型表：`config({ provider })` 会给每个 provider
 * 注册 `models`。这组用例钉住三件事：
 *   ① 插件账户走插件模型表，不发任何 HTTP 请求
 *   ② 拿不到模型表时**明确失败**，绝不把空清单当成"模型全下线"
 *   ③ 普通供应商账户的行为逐字不变（这条路不能被顺手改坏）
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { modelsFromPlugin } from '@airouter/catalog';
import {
  listCatalogOfAccount,
  listSyncRuns,
  setAccountPluginProvider,
} from '@airouter/storage';
import { createSupplier, addKey } from '@airouter/admin';
import { ADMIN, DEMO_PLUGIN_ID, createPluginFixture, type PluginFixture } from './plugin-fixture';

/**
 * 用真实的插件夹具，而不是往注册表里塞内存条目。
 *
 * ── 为什么不能用内存条目 ──
 * `buildApp` 会先 `loadRuntimePluginsFromDir` 扫磁盘，**后执行**，
 * 它把扫到的条目 `set` 进注册表 —— 先前塞进去的会被覆盖成
 * `plugin: null`（"装了但没启用"）。第一次尝试就撞在这里：
 * 断言失败信息是 `plugin_not_loaded`，而测试本身看起来完全正确。
 *
 * 夹具里的 demo 插件在 `config()` 里注册了 `demo-fast`，
 * 走的正是真实 magpie 插件的路径。
 */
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

/**
 * 造一个最小可用的插件实例：`config()` 往 `cfg.provider[provider].models`
 * 写模型表，形状与真实 magpie 插件一致（minimax 有 8 个）。
 *
 * 只在 **A 组**用 —— B/C/D 必须走真实夹具，因为那些用例要验证
 * "注册表里真正加载过的插件"这条链路，替身会把整条链路变成自证。
 */
function fakeInstance(models: Record<string, string[]>): {
  config?: (cfg: Record<string, unknown>) => void;
} {
  return {
    config(cfg: Record<string, unknown>) {
      const providers: Record<string, unknown> = {};
      for (const [provider, ids] of Object.entries(models)) {
        providers[provider] = {
          name: provider,
          models: Object.fromEntries(ids.map((id) => [id, { name: id }])),
        };
      }
      cfg.provider = providers;
    },
  };
}

describe('A. modelsFromPlugin（纯函数，不碰库也不碰网络）', () => {
  it('从 config() 注册的模型表取出 id，排序稳定', async () => {
    const inst = fakeInstance({ 'minimax-code': ['MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M3.1-Flash-Preview'] });
    const ids = await modelsFromPlugin({ instanceFor: () => inst }, 'minimax-code');
    expect(ids).toEqual(['MiniMax-M2.7', 'MiniMax-M3', 'MiniMax-M3.1-Flash-Preview']);
  });

  it('只取本 provider 的模型，不把另一个通道的混进来', async () => {
    const inst = fakeInstance({
      'minimax-code': ['cn-model'],
      'minimax-code-global': ['global-model'],
    });
    expect(await modelsFromPlugin({ instanceFor: () => inst }, 'minimax-code')).toEqual(['cn-model']);
    expect(await modelsFromPlugin({ instanceFor: () => inst }, 'minimax-code-global')).toEqual(['global-model']);
  });

  it('provider 没有任何模型 → 空数组（调用方须明确失败，不能当"没模型"）', async () => {
    const inst = fakeInstance({ 'minimax-code': [] });
    expect(await modelsFromPlugin({ instanceFor: () => inst }, 'minimax-code')).toEqual([]);
  });

  it('config() 抛异常 → 空数组，不把异常抛给刷新编排', async () => {
    const inst = {
      config() {
        throw new Error('plugin bug');
      },
    };
    expect(await modelsFromPlugin({ instanceFor: () => inst }, 'p')).toEqual([]);
  });

  it('实例不存在 / 没有 config → 空数组', async () => {
    expect(await modelsFromPlugin({ instanceFor: () => null }, 'p')).toEqual([]);
    expect(await modelsFromPlugin({ instanceFor: () => ({}) }, 'p')).toEqual([]);
  });
});

/**
 * D-69：实时能力优先。插件的 `models(provider, { auth })` 把静态表作为
 * `provider.models` 传入，在它之上增补；没凭据 / 钩子抛错都回退静态表。
 */
describe('A2. modelsFromPlugin 实时优先（D-69）', () => {
  const staticInst = fakeInstance({ p: ['static-a', 'static-b'] });

  it('有凭据且插件返回实时清单 → 用实时清单', async () => {
    const inst = {
      ...staticInst,
      models: (provider: { models: Record<string, unknown> }, { auth }: { auth?: unknown }) => {
        expect(Object.keys(provider.models)).toEqual(['static-a', 'static-b']);
        expect(auth).toEqual({ type: 'oauth', access: 'tok' });
        return { ...provider.models, 'live-new': { name: 'live-new' } };
      },
    };
    const ids = await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => ({ type: 'oauth', access: 'tok' }) },
      'p',
    );
    expect(ids).toEqual(['live-new', 'static-a', 'static-b']);
  });

  it('models 嵌在 provider 子对象（真实 magpie 形状）→ 同样能读到实时清单', async () => {
    const inst = {
      config: staticInst.config,
      provider: {
        models: (provider: { models: Record<string, unknown> }) => ({
          ...provider.models,
          'nested-live': { name: 'nested-live' },
        }),
      },
    };
    const ids = await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => ({ type: 'oauth', access: 'tok' }) },
      'p',
    );
    expect(ids).toEqual(['nested-live', 'static-a', 'static-b']);
  });

  it('没有凭据 → 不外呼，用静态表', async () => {
    let called = false;
    const inst = {
      ...staticInst,
      models: () => { called = true; return { 'live-new': {} }; },
    };
    const ids = await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => null },
      'p',
    );
    expect(called).toBe(false);
    expect(ids).toEqual(['static-a', 'static-b']);
  });

  it('没有 authFor 端口 → 不外呼，用静态表', async () => {
    let called = false;
    const inst = {
      ...staticInst,
      models: () => { called = true; return { 'live-new': {} }; },
    };
    expect(await modelsFromPlugin({ instanceFor: () => inst }, 'p'))
      .toEqual(['static-a', 'static-b']);
    expect(called).toBe(false);
  });

  it('插件 models() 抛错 → 回退静态表，不清空目录', async () => {
    const inst = {
      ...staticInst,
      models: () => { throw new Error('upstream down'); },
    };
    expect(await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => ({ type: 'oauth', access: 'tok' }) },
      'p',
    )).toEqual(['static-a', 'static-b']);
  });

  it('插件 models() 返回 null → 回退静态表', async () => {
    const inst = { ...staticInst, models: () => null };
    expect(await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => ({ type: 'oauth', access: 'tok' }) },
      'p',
    )).toEqual(['static-a', 'static-b']);
  });

  it('authFor 抛错 → 当作未登录，不外呼', async () => {
    let called = false;
    const inst = {
      ...staticInst,
      models: () => { called = true; return { 'live-new': {} }; },
    };
    expect(await modelsFromPlugin(
      { instanceFor: () => inst, authFor: () => { throw new Error('db gone'); } },
      'p',
    )).toEqual(['static-a', 'static-b']);
    expect(called).toBe(false);
  });
});

/** 建一个插件账户：providerType=plugin:<id>、绑定 provider、占位 base_url */
async function pluginAccount(
  provider = 'demo',
  name = `plugin:${DEMO_PLUGIN_ID}`,
): Promise<string> {
  const acc = await createSupplier(F.db, {
    name,
    providerType: `plugin:${DEMO_PLUGIN_ID}`,
    /** 与 `baseUrlOf` 同款占位地址 —— 拼 /v1/models 必然 404 */
    openaiBaseUrl: 'https://account.example.cn',
  });
  await addKey(F.db, acc.accountPk, { secret: 'placeholder-key' });
  if (provider) await setAccountPluginProvider(F.db, acc.accountPk, provider);
  return acc.accountPk;
}

const REFRESH = '/api/v1/admin/model-catalog/refresh';

describe('B. 插件账户刷新：走插件模型表，不发 HTTP', () => {
  it('目录来自插件 config() 注册的模型表，fetch 一次都没被调用', async () => {
    let calls = 0;
    const { app, loginSessions } = await F.appWithPlugin({
      catalogFetchImpl: (async () => {
        calls += 1;
        throw new Error('must not be called for plugin accounts');
      }) as unknown as typeof fetch,
    });
    try {
      const pk = await pluginAccount();
      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      expect(r.statusCode).toBe(200);
      expect(calls).toBe(0);

      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.errorCode).toBeNull();
      expect(one.ok).toBe(true);
      /* 夹具的 demo 插件注册了一个模型：demo-fast */
      expect(one.added).toBe(1);

      const rows = await listCatalogOfAccount(F.db, pk);
      expect(rows.map((x) => x.realModel)).toEqual(['demo-fast']);
      expect(rows[0]?.source).toBe('discovered');
      expect(rows[0]?.status).toBe('active');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('再次刷新：模型不变 → unchanged，不重复插入', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const pk = await pluginAccount();
      await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });

      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.ok).toBe(true);
      expect(one.added).toBe(0);
      expect(one.unchanged).toBe(1);
      expect(await listCatalogOfAccount(F.db, pk)).toHaveLength(1);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 拿不到模型表时明确失败，绝不清空目录', () => {
  it('插件账户的 provider 不在插件声明里 → 空清单 → plugin_models_unavailable', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /**
       * 绑一个插件没注册的 provider：`config()` 里只有 `demo`，
       * 于是模型表里取不到这一格 —— 必须明确失败，
       * 而不是把"取不到"当成"这个账户没有模型"写进目录
       * （那会把已有行标成 unavailable，使用者以为模型全下线了）。
       */
      const pk = await pluginAccount('no-such-provider');
      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });

      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.ok).toBe(false);
      expect(one.errorCode).toBe('plugin_models_unavailable');
      /* 一条目录行都不该被写出来 */
      expect(await listCatalogOfAccount(F.db, pk)).toHaveLength(0);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('已经刷过之后取不到模型表 → 原有目录行保持 active，不被清空/不标下线', async () => {
    /* 先用正常的 provider 刷一次 */
    const first = await F.appWithPlugin();
    let pk = '';
    try {
      pk = await pluginAccount('demo');
      await first.app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      expect(await listCatalogOfAccount(F.db, pk)).toHaveLength(1);
    } finally {
      first.loginSessions.dispose();
      await first.app.close();
    }

    /* 把账户的 provider 改成一个插件不认识的通道，再刷 */
    await setAccountPluginProvider(F.db, pk, 'no-such-provider');
    const second = await F.appWithPlugin();
    try {
      const r = await second.app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.ok).toBe(false);
      expect(one.errorCode).toBe('plugin_models_unavailable');

      const rows = await listCatalogOfAccount(F.db, pk);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe('active');
    } finally {
      second.loginSessions.dispose();
      await second.app.close();
    }
  });

  it('插件未启用（代码没进进程）→ plugin_not_loaded，说清"先启用"而不是 404', async () => {
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const pk = await pluginAccount();
      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.ok).toBe(false);
      expect(one.errorCode).toBe('plugin_not_loaded');
      expect(String(one.message)).toContain(DEMO_PLUGIN_ID);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('插件账户没有绑定 provider → 说清"没有通道"，不猜一个', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const pk = await pluginAccount('');
      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === pk);
      expect(one.ok).toBe(false);
      expect(one.errorCode).toBe('plugin_models_unavailable');
      expect(String(one.message)).toContain('no provider bound');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('失败会留下 failed 的 sync_run，让"从没刷过"与"每次都失败"能区分', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const pk = await pluginAccount('no-such-provider');
      await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });

      const runs = await listSyncRuns(F.db, { accountPk: pk });
      expect(runs.length).toBeGreaterThan(0);
      expect(runs[0]?.result).toBe('failed');
      expect(runs[0]?.errorCode).toBe('plugin_models_unavailable');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 普通供应商账户的行为不被顺手改坏', () => {
  it('非插件账户仍走 /v1/models，两个路径互不干扰', async () => {
    let calledUrl = '';
    const { app, loginSessions } = await F.appWithPlugin({
      catalogFetchImpl: (async (url: string) => {
        calledUrl = String(url);
        return new Response(
          JSON.stringify({ object: 'list', data: [{ id: 'gpt-x', object: 'model' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });
    try {
      const normal = await createSupplier(F.db, {
        name: 'normal', providerType: 'openai_compatible',
        openaiBaseUrl: 'https://api.example.com/v1',
      });
      await addKey(F.db, normal.accountPk, { secret: 'sk-normal-0001' });

      const r = await app.inject({ method: 'POST', url: REFRESH, headers: ADMIN, payload: {} });
      expect(calledUrl).toBe('https://api.example.com/v1/models');

      const one = r.json().results.find((x: { accountPk: string }) => x.accountPk === normal.accountPk);
      expect(one.ok).toBe(true);
      expect((await listCatalogOfAccount(F.db, normal.accountPk)).map((x) => x.realModel))
        .toEqual(['gpt-x']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
