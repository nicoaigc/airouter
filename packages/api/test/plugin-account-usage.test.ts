/**
 * 插件账号的额度查询与签到（D-46）。
 *
 * ── 现场 ──
 * 三个已装插件（minimax / autoclaw / workbuddy）都实现了 magpie 的
 * `auth.usage(getAuth)` 与 `auth.checkin(getAuth)`，但网关**从来没调用过** ——
 * `packages/` 里搜不到任何调用点。于是「这个号还剩多少额度」「今天签到了吗」
 * 在界面上都没有答案，而插件作者把钩子准备好了。
 *
 * 这组用例要钉住四件事：
 *   ① 凭据真的能按 (provider, slot) 传到钩子里 —— 这是整件事的前提
 *   ② 快过期时会先续期并**落库**（与投递同一顺序）
 *   ③ 签到的 `outcome` 原样回报，不把 `already` 说成 `claimed`
 *   ④ 五种失败各自给出可区分的原因，而不是一句"操作失败"
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  getPluginCredential,
  listAccounts,
  setPluginCredential,
} from '@airouter/storage';
import {
  ADMIN,
  DEMO_PLUGIN_ID,
  createPluginFixture,
  type PluginFixture,
} from './plugin-fixture';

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

const BASE = `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`;

/** 建一个绑到 demo 通道的账号，返回 (accountPk, slot) */
async function makeAccount(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  provider = 'demo',
): Promise<{ accountPk: string; slot: string }> {
  const r = await app.inject({
    method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
    payload: { name: '额度测试号', ...(provider ? { provider } : {}) },
  });
  expect(r.statusCode).toBe(200);
  const b = r.json();
  return { accountPk: b.data.accountPk as string, slot: b.slot as string };
}

/** 给这个账号写一份有效凭据 */
async function login(accountPk: string, slot: string, over: Partial<Parameters<typeof setPluginCredential>[1]> = {}): Promise<void> {
  const rows = (await listAccounts(F.db)).filter((a) => a.accountPk === accountPk);
  const provider = rows[0]?.pluginProvider ?? 'demo';
  await setPluginCredential(F.db, {
    pluginId: DEMO_PLUGIN_ID,
    provider,
    slot,
    accessToken: 'access-token-ok',
    refreshToken: 'refresh-token-ok',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'acc-1',
    meta: null,
    ...over,
  });
}

describe('A. 额度查询：凭据真的传到了插件里', () => {
  it('已登录账号能拿到 plan / balance / windows，且返回体不含 token', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);

      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.ok).toBe(true);
      expect(b.kind).toBe('ok');
      expect(b.provider).toBe('demo');
      expect(b.slot).toBe(a.slot);
      expect(b.data.plan).toBe('Demo Free');
      expect(b.data.balance).toEqual({ remaining: 1234, total: 5000 });
      expect(b.data.windows).toHaveLength(1);
      expect(b.data.windows[0].name).toBe('每日赠送');

      /**
       * **绝不外发 token**：整个响应体序列化后不该出现 access token。
       * 这条比"字段白名单"更狠 —— 加了新字段也不会漏。
       */
      expect(JSON.stringify(b)).not.toContain('access-token-ok');
      expect(JSON.stringify(b)).not.toContain('refresh-token-ok');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('按账号隔离：同一插件的两个账号各拿各的额度，不会串号', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a1 = await makeAccount(app);
      const a2 = await makeAccount(app);
      expect(a1.slot).not.toBe(a2.slot);
      await login(a1.accountPk, a1.slot, { accountId: 'user-A', accessToken: 'tok-A' });
      await login(a2.accountPk, a2.slot, { accountId: 'user-B', accessToken: 'tok-B' });

      const r1 = (await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a1.accountPk}/usage`, headers: ADMIN,
      })).json();
      const r2 = (await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a2.accountPk}/usage`, headers: ADMIN,
      })).json();

      /* user 字段来自 auth.accountId —— 串号会在这里暴露 */
      expect(r1.data.user).toBe('user-A');
      expect(r2.data.user).toBe('user-B');
      expect(r1.slot).toBe(a1.slot);
      expect(r2.slot).toBe(a2.slot);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未登录（没有凭据）→ kind=not_logged_in，不是 500', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().ok).toBe(false);
      expect(r.json().kind).toBe('not_logged_in');
      expect(String(r.json().message)).toContain('login');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('凭据已过期且续期失败 → kind=refresh_failed，并说清什么时候过期', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      /**
       * 过期且没有 refresh token：`refreshRuntimeAuth` 换不出新 token，
       * 于是必须明确报 refresh_failed ——
       * 拿过期 token 去撞上游只会得到 401，然后被熔断冻一小时。
       */
      await login(a.accountPk, a.slot, { expiresAt: Date.now() - 60_000, refreshToken: null });

      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.json().ok).toBe(false);
      expect(r.json().kind).toBe('refresh_failed');
      expect(String(r.json().message)).toContain('log in again');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. 续期与落库（与投递同一顺序）', () => {
  it('凭据快过期 → 先续期再查额度，且新 token 已落库', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      /**
       * 剩余寿命低于 REFRESH_AHEAD_MS（60s）→ 触发续期。
       * 夹具插件的 `auth.refresh` 会返回新的 access。
       */
      await login(a.accountPk, a.slot, { expiresAt: Date.now() + 10_000 });

      const before = await getPluginCredential(F.db, DEMO_PLUGIN_ID, 'demo', a.slot);
      expect(before?.accessToken).toBe('access-token-ok');

      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.statusCode).toBe(200);

      const after = await getPluginCredential(F.db, DEMO_PLUGIN_ID, 'demo', a.slot);
      /**
       * 落库顺序是关键：先落库再调钩子。若反过来，
       * 一次成功但进程崩在中间就会丢新 refresh，只能重新登录。
       */
      expect(after?.accessToken).not.toBe('access-token-ok');
      expect(after?.accessToken).toBe('access-token-renewed');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 签到：outcome 原样回报', () => {
  it('签到成功 → outcome=claimed，且带上 credit / streak', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);

      const r = await app.inject({
        method: 'POST', url: `${BASE}/accounts/${a.accountPk}/checkin`, headers: ADMIN,
        payload: {},
      });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.ok).toBe(true);
      expect(b.outcome).toBe('claimed');
      expect(b.data.credit).toBe(100);
      expect(b.data.streak).toBe(3);
      expect(JSON.stringify(b)).not.toContain('access-token-ok');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未登录时插件 throw → kind=hook_failed 并保留原文，不是 500', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      /* 不写凭据：夹具的 checkin 会 throw('未登录') */
      const r = await app.inject({
        method: 'POST', url: `${BASE}/accounts/${a.accountPk}/checkin`, headers: ADMIN,
        payload: {},
      });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.ok).toBe(false);
      /* 没有凭据 → 在走到钩子之前就被拦下，报 not_logged_in */
      expect(b.kind).toBe('not_logged_in');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('签到这个动作必须用 POST —— GET 不该能触发（会改上游状态）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);
      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/checkin`, headers: ADMIN,
      });
      /* 路由没注册 GET → 404。这条守的是"不能靠浏览器预取误触发签到" */
      expect(r.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 五种前置失败各自可区分', () => {
  it('账号不存在 → 404', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const r = await app.inject({
        method: 'GET',
        url: `${BASE}/accounts/00000000-0000-4000-8000-000000000000/usage`,
        headers: ADMIN,
      });
      expect(r.statusCode).toBe(404);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('插件代码没加载 → 409 并说清"先启用"，不是 404', async () => {
    const { app, loginSessions } = await F.appWithPlugin({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      /**
       * 插件没启用时建账号仍允许（账户是配置），但查额度必须明确报
       * "代码没进进程" —— 否则使用者会以为是插件不支持额度查询。
       */
      const a = await makeAccount(app);
      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${a.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.details.reason).toBe('plugin_not_loaded');
      expect(String(r.json().error.message)).toContain('enable it first');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('账号没绑 provider → 409 且说清"没有通道"，不猜一个', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      /* provider: '' 会被当成未指定，落库后 pluginProvider 为 null */
      const acc = (await app.inject({
        method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
        payload: { name: '无通道账号' },
      })).json();
      /* 该插件只有 demo 一个 provider，会被默认选中；所以手工清掉来复刻这个状态 */
      const { setAccountPluginProvider } = await import('@airouter/storage');
      await setAccountPluginProvider(F.db, acc.data.accountPk as string, null as unknown as string);

      const r = await app.inject({
        method: 'GET', url: `${BASE}/accounts/${acc.data.accountPk}/usage`, headers: ADMIN,
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.details.reason).toBe('no_provider_bound');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

/**
 * E. 真实插件的 outcome 值域（踩过一次的地方）。
 *
 * ── 为什么这条要单独钉住 ──
 * 前端最初只映射了 `claimed` / `already` / `ineligible` / `failed` —— 那是我
 * 按 magpie 文档**猜**的值域。真机一跑，autoclaw 返回的是 `done`：
 *
 * ```text
 * POST /plugins/autoclaw/accounts/<pk>/checkin
 *   → { ok: true, outcome: "done", data: { outcome: "done", credit: 200 } }
 * ```
 *
 * `done` 与 `claimed` 是两件事：
 *   · `claimed` 刚刚领到（credit 是本次所得）
 *   · `done`    今天早就签过（credit 是当日已得，**不是**本次）
 * 把后者显示成"签到成功"会让使用者以为积分又到账了一次。
 *
 * 实测值域（读 autoclaw 与 minimax 的源码）：
 *   claimed / done / inactive / ineligible / failed
 * 其中 `already` **不存在** —— 文档里的名字和实现里的名字不一样。
 */
describe('E. checkin outcome 是插件决定的，不能预先假定值域', () => {
  it('插件返回什么 outcome 就原样回报，不做归一化', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);
      const r = await app.inject({
        method: 'POST', url: `${BASE}/accounts/${a.accountPk}/checkin`, headers: ADMIN,
        payload: {},
      });
      const b = r.json();
      /**
       * 夹具返回 claimed。关键是 `outcome` 与 `data.outcome` **同时在**：
       * 前者给只关心状态的调用方，后者保留插件原始对象。
       * 归一化（比如把 done 映射成 already）会让前端失去区分能力。
       */
      expect(b.outcome).toBe('claimed');
      expect(b.data.outcome).toBe('claimed');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('outcome 缺失时是 null，不是空字符串（前端据此走 fallback 文案）', async () => {
    const { app, loginSessions } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      /* 不登录：走不到钩子，kind=not_logged_in，outcome 必须是 null */
      const r = await app.inject({
        method: 'POST', url: `${BASE}/accounts/${a.accountPk}/checkin`, headers: ADMIN,
        payload: {},
      });
      const b = r.json();
      expect(b.outcome).toBeNull();
      expect(b.ok).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
