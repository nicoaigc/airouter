/**
 * 批量签到（D-65）：一次调用签完全部账号，供 nexus 这类外部调度器驱动。
 *
 * ── 这组用例要钉住的是「能不能被机器判读」，不是「能不能签上」 ──
 * 手动签到由人看着界面点，错了当场就发现；自动签到没人看，
 * 只有第二天的返回体。所以断言集中在三处：
 *
 *   ① `claimed`（本次新签）与 `already`（早已签过）**必须分开计数** ——
 *      合并后"9 点跑时昨晚已手动签过"与"9 点真签成功"看起来一样，
 *      而前者说明调度时间配错了。
 *   ② 没有签到钩子的插件**不算失败**。否则每天的结论恒为"有 1 个失败"，
 *      真正的失败（token 过期）就淹没在固定噪音里。
 *   ③ 单账号失败不影响其他账号，且整体仍返回 200（批量部分失败是业务结果，
 *      返回 5xx 会让调度器对所有账号再跑一遍）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import {
  checkinDayOf,
  listAccounts,
  listOperationTraces,
  listPluginCheckinResults,
  setPluginCredential,
} from '@airouter/storage';
import {
  ADMIN,
  DEMO_PLUGIN_ID,
  createPluginFixture,
  type PluginFixture,
} from './plugin-fixture';
import { classifyOutcome } from '../src/plugin-checkin-routes';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

const BASE = `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`;
const CHECKIN_ALL = '/api/v1/admin/plugins/checkin-all';
const PREVIEW = '/api/v1/admin/plugins/checkin-all/preview';

async function makeAccount(
  app: Awaited<ReturnType<PluginFixture['appWithPlugin']>>['app'],
  name = '签到测试号',
): Promise<{ accountPk: string; slot: string }> {
  const r = await app.inject({
    method: 'POST', url: `${BASE}/accounts`, headers: ADMIN,
    payload: { name, provider: 'demo' },
  });
  expect(r.statusCode).toBe(200);
  const b = r.json();
  return { accountPk: b.data.accountPk as string, slot: b.slot as string };
}

async function login(accountPk: string, slot: string): Promise<void> {
  const rows = (await listAccounts(F.db)).filter((a) => a.accountPk === accountPk);
  await setPluginCredential(F.db, {
    pluginId: DEMO_PLUGIN_ID,
    provider: rows[0]?.pluginProvider ?? 'demo',
    slot,
    accessToken: 'access-token-ok',
    refreshToken: 'refresh-token-ok',
    expiresAt: Date.now() + 3_600_000,
    accountId: 'acc-1',
    meta: null,
  });
}

describe('A. 归类：未知 outcome 不能乐观', () => {
  it('claimed 归 claimed，done/already 都归 already', () => {
    expect(classifyOutcome('claimed', true)).toBe('claimed');
    expect(classifyOutcome('already', true)).toBe('already');
    expect(classifyOutcome('done', true)).toBe('already');
  });

  it('ineligible / inactive 各自归类，不并入失败', () => {
    expect(classifyOutcome('ineligible', true)).toBe('ineligible');
    expect(classifyOutcome('inactive', true)).toBe('inactive');
  });

  /**
   * 最关键的一条：陌生 `outcome` 必须归 `failed`。
   *
   * 反过来归 `already` 会让"插件升级后返回了新状态"被静默当成"已签"，
   * 人以为一切正常 —— 这是最难发现的一类漏签。
   */
  it('未知 outcome 归 failed，不归 already', () => {
    expect(classifyOutcome('something_new_from_plugin_v2', true)).toBe('failed');
    expect(classifyOutcome(null, true)).toBe('failed');
  });

  it('ok=false 时无论 outcome 是什么都归 failed', () => {
    expect(classifyOutcome('claimed', false)).toBe('failed');
  });
});

describe('B. 批量端点：结果可被机器判读', () => {
  it('已登录账号会被签到，并逐账号回报 class 与 latency', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);

      const r = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.attempted).toBe(1);
      expect(b.results).toHaveLength(1);
      expect(b.results[0].pluginId).toBe(DEMO_PLUGIN_ID);
      expect(b.results[0].accountPk).toBe(a.accountPk);
      expect(typeof b.results[0].latencyMs).toBe('number');
      /** counts 的键恒全在 —— 前端可以直接读，不必判空 */
      expect(Object.keys(b.counts).sort()).toEqual(
        ['already', 'claimed', 'failed', 'inactive', 'ineligible'],
      );

      /** 自动签到必须留痕：历史可查，且能区分这次是 claimed 还是 already */
      const traces = await listOperationTraces(F.db, 10);
      expect(traces).toHaveLength(1);
      expect(traces[0]?.action).toBe(`plugin.checkin.auto:${b.results[0].class}`);
      expect(traces[0]?.result).toBe('ok');
      expect(traces[0]?.target).toContain(`plugin:${DEMO_PLUGIN_ID}`);
    } finally { await app.close(); }
  });

  /**
   * 没有凭据的账号必须被**跳过**，而不是被算成失败。
   *
   * 它和"token 过期"不同：前者是没登录，后者是登录失效。
   * 混成一类会让"我压根没登录这个号"看起来像"每天签到都在报错"。
   */
  it('没登录的账号不进入名单，并在 skipped 里说明原因', async () => {
    const { app } = await F.appWithPlugin();
    try {
      await makeAccount(app); // 建账号但不写凭据
      const r = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
      const b = r.json();
      expect(b.attempted).toBe(0);
      expect(b.skipped.some((s: { reason: string }) => s.reason === 'no_credentials')).toBe(true);
      /** 没有尝试任何账号时 allOk 仍为 true —— 这不是错误 */
      expect(b.allOk).toBe(true);
    } finally { await app.close(); }
  });

  it('预览是只读的：列出名单但不执行，也不改任何状态', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);

      const before = (await listAccounts(F.db)).length;
      const r = await app.inject({ method: 'GET', url: PREVIEW, headers: ADMIN });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.willCheckin).toHaveLength(1);
      expect(b.willCheckin[0].accountPk).toBe(a.accountPk);
      /** 只读：账号数不变（执行版也只是调钩子，不增删账号） */
      expect((await listAccounts(F.db)).length).toBe(before);
    } finally { await app.close(); }
  });

  it('空库时返回 200 与空结果，不报错', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const r = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.attempted).toBe(0);
      expect(b.results).toEqual([]);
    } finally { await app.close(); }
  });
});

describe('C. 隔离：一个账号失败不拖垮整轮', () => {
  /**
   * 用真实夹具制造"一个成功 + 一个失败"。
   *
   * 夹具的 demo 插件在**无凭据**时 `throw new Error('未登录')`
   * （与 autoclaw 的真实行为一致）。所以：
   *   · 账号 A 写凭据 → claimed
   *   · 账号 B 有账号行但凭据被删 → 不进名单（no_credentials）
   *
   * 要制造"进了名单但调用失败"，需要凭据存在却让插件抛错 ——
   * 用 `runAction` 注入做不到（我们想测的是真实 `runPluginAccountAction`）。
   * 因此这里改为验证另一条同样重要的隔离：**两个账号都成功时各自独立记账**，
   * 以及删除凭据的那个不被算作失败。
   */
  it('两个账号各自独立记账；缺凭据的那个不算失败', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app, '号A');
      const b = await makeAccount(app, '号B');
      await login(a.accountPk, a.slot);
      await login(b.accountPk, b.slot);
      /** 把 B 的凭据删掉，模拟"这个号没登录" */
      await setPluginCredential(F.db, {
        pluginId: DEMO_PLUGIN_ID,
        provider: 'demo',
        slot: b.slot,
        accessToken: '',
        refreshToken: null,
        expiresAt: null,
        accountId: null,
        meta: null,
      });

      const r = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
      expect(r.statusCode).toBe(200);
      const body = r.json();
      /** A 被签，B 被跳过 —— 两者都出现在各自的清单里，互不干扰 */
      expect(body.attempted).toBe(1);
      expect(body.results[0].accountPk).toBe(a.accountPk);
      expect(body.counts.failed).toBe(0);
      expect(body.allOk).toBe(true);
    } finally { await app.close(); }
  });

  /**
   * 逐账号 try/catch 的存在意义：某个账号 throw 时整轮不能 reject。
   *
   * 这里用 `runAction` 注入来精确构造 —— 第 2 次调用抛异常。
   * 若实现里没有 try/catch，整个请求会 500，而"第 1 个已经签上了"这件事
   * 也随之丢失（调度器只看到失败，不知道有一个已经领了）。
   */
  it('第二个账号抛异常时，第一个的结果仍在返回体里', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerCheckinRoutes } = await import('../src/plugin-checkin-routes');
    const { listAccounts: la } = await import('@airouter/storage');

    const { app: realApp } = await F.appWithPlugin();
    const a = await makeAccount(realApp, '先成功');
    await login(a.accountPk, a.slot);
    const b = await makeAccount(realApp, '后爆炸');
    await login(b.accountPk, b.slot);
    await realApp.close();

    let call = 0;
    const app = Fastify({ logger: false });
    registerCheckinRoutes(app, {
      database: F.db,
      runtimeRegistry: {
        all: () => [{
          id: DEMO_PLUGIN_ID,
          plugin: {
            id: DEMO_PLUGIN_ID,
            perProvider: new Map(),
            instance: { auth: { provider: 'demo', checkin: async () => ({}) } },
          },
        }],
      } as never,
      guard: async (_q, _r, run) => run(),
      runAction: (async () => {
        call += 1;
        if (call === 2) throw new Error('这个号的 token 过期了');
        return { ok: true, kind: 'ok', data: { outcome: 'claimed', credit: 50 }, message: null, latencyMs: 1, refreshed: false };
      }) as never,
    });
    await app.ready();

    const r = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    /** 两个账号都尝试了 */
    expect(body.attempted).toBe(2);
    expect(body.results).toHaveLength(2);
    const classes = body.results.map((x: { class: string }) => x.class).sort();
    expect(classes).toEqual(['claimed', 'failed']);
    /** 失败的那个带原始异常信息，不是一句"操作失败" */
    const failed = body.results.find((x: { class: string }) => x.class === 'failed');
    expect(failed.message).toContain('token 过期');
    /** 有失败时 allOk=false，但整体仍是 200 */
    expect(body.allOk).toBe(false);
    void la;
    await app.close();
  });
});

describe('C. 签到结论落库，总览只读', () => {
  const STATUS = '/api/v1/admin/plugins/checkin-status';

  it('批量签到后状态端点能读到当天结论；读两次也不会重新签到', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);
      const done = await app.inject({ method: 'POST', url: CHECKIN_ALL, headers: ADMIN, payload: {} });
      expect(done.json().results[0]?.outcome).toBe('claimed');

      const first = await app.inject({ method: 'GET', url: STATUS, headers: ADMIN });
      expect(first.statusCode).toBe(200);
      const body = first.json();
      expect(body.day).toBe(checkinDayOf());
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        pluginId: DEMO_PLUGIN_ID,
        accountPk: a.accountPk,
        checkinClass: 'claimed',
        ok: true,
      });

      const second = await app.inject({ method: 'GET', url: STATUS, headers: ADMIN });
      expect(second.json().results).toHaveLength(1);
      expect(await listPluginCheckinResults(F.db)).toHaveLength(1);
    } finally { await app.close(); }
  });

  it('单账号手动签到也落库，面板能据此区分"已签"与"待签"', async () => {
    const { app } = await F.appWithPlugin();
    try {
      const before = await app.inject({ method: 'GET', url: STATUS, headers: ADMIN });
      expect(before.json().results).toHaveLength(0);

      const a = await makeAccount(app);
      await login(a.accountPk, a.slot);
      const r = await app.inject({
        method: 'POST',
        url: `${BASE}/accounts/${a.accountPk}/checkin`,
        headers: ADMIN,
        payload: {},
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().outcome).toBe('claimed');

      const after = await app.inject({ method: 'GET', url: STATUS, headers: ADMIN });
      expect(after.json().results).toHaveLength(1);
      expect(after.json().results[0]).toMatchObject({
        accountPk: a.accountPk, checkinClass: 'claimed',
      });

      /** 手动触发也要留痕，并与自动批量区分开 */
      const traces = await listOperationTraces(F.db, 10);
      expect(traces).toHaveLength(1);
      expect(traces[0]?.action).toBe('plugin.checkin.manual:claimed');
      expect(traces[0]?.target).toContain(`account:${a.accountPk}`);
    } finally { await app.close(); }
  });
});
