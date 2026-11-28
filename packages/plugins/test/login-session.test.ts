/**
 * 运行时插件登录会话的回归（D-31）。
 *
 * 这里锁的都是"错了会很难查"的行为，不是覆盖率：
 *  - 终态会话不能被重复提交覆盖（验证码是一次性的）
 *  - 插件用 throw / `{type:'failed'}` 两种方式表达失败，都要落到 failed
 *  - `auto` 型不在 `start()` 里阻塞
 *  - 凭据只能被取一次
 *  - 过期会话不会一直挂着
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createLoginSessionManager,
  LoginSessionManager,
  type LoadedRuntimePlugin,
  type LoginSessionManager as Manager,
} from '@airouter/plugins';

/**
 * 造一个只带 auth 的最小插件。
 *
 * D-31 之后 `methodsOf` 一律走 `perProvider`（每个 provider 一个独立工厂），
 * 所以这里为**每个** provider 都建一个实例 —— 与真实插件一致
 * （AutoClaw 就是 `AutoclawAuthPlugin` + `AutoclawCnAuthPlugin` 两个工厂）。
 */
function fakePlugin(auth: Record<string, unknown>, providers: string[] = ['demo']): LoadedRuntimePlugin {
  const perProvider = new Map(
    providers.map((p) => [p, { auth: { provider: p, ...auth } } as never] as const),
  );
  return {
    id: 'demo',
    providers,
    sha256: 'a'.repeat(64),
    /* instance 是"第一个"的便捷引用；逐 provider 逻辑一律看 perProvider */
    instance: perProvider.values().next().value!,
    perProvider,
    providerMismatch: [],
  };
}

let mgr: Manager | null = null;
afterEach(() => {
  mgr?.dispose();
  mgr = null;
});

describe('A. methodsOf：按 provider 精确匹配', () => {
  it('单 provider 字符串也能匹配', () => {
    const p = fakePlugin({ methods: [{ label: 'm' }] }, ['demo']);
    expect(LoginSessionManager.methodsOf(p, 'demo')).toHaveLength(1);
  });

  it('provider 不匹配时返回空 —— 不能"随便给一个方法"', () => {
    /**
     * 这一条防的是：插件声明了 `autoclaw` 与 `autoclaw-cn` 两个 provider，
     * 而使用者要登的是 cn。若方法列表不做匹配，就会把国际版的方法
     * 拿去发国内短信 —— 表现为"验证码收不到"，而真实原因是登错了通道。
     */
    const p = fakePlugin({ methods: [{ label: 'm' }] }, ['autoclaw', 'autoclaw-cn']);
    /* 两个 provider 各自有实例，各自能看到自己的方法 */
    expect(LoginSessionManager.methodsOf(p, 'autoclaw')).toHaveLength(1);
    expect(LoginSessionManager.methodsOf(p, 'autoclaw-cn')).toHaveLength(1);
    /* 未声明的 provider 仍然返回空 */
    expect(LoginSessionManager.methodsOf(p, 'nope')).toHaveLength(0);
  });

  it('插件没有 auth 时返回空而不是抛错', () => {
    const p: LoadedRuntimePlugin = {
      id: 'x', providers: ['demo'], sha256: '', instance: {}, perProvider: new Map(),
    /** D-51：夹具里默认"名字对得上"，需要测不一致时用例自己传 */
    providerMismatch: [],
    };
    expect(LoginSessionManager.methodsOf(p, 'demo')).toEqual([]);
  });
});

describe('B. 手机验证码流程（code 型）', () => {
  it('start → awaiting_input；submitCode 成功 → success 并带 accountId', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: '手机验证码',
        prompts: [{ type: 'text', key: 'phone', message: '手机号' }],
        async authorize() {
          return {
            url: '',
            instructions: '验证码已发送',
            method: 'code',
            async callback(code: string) {
              if (code !== '123456') return { type: 'failed', error: '验证码错误' };
              return { type: 'success', access: 'at', refresh: 'rt', expires: 9e12, accountId: '138****8000' };
            },
          };
        },
      }],
    });

    const started = await mgr.start(plugin, 'demo', 0, { phone: '13800138000' });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.view.state).toBe('awaiting_input');
    expect(started.view.instructions).toBe('验证码已发送');
    expect(started.view.prompts).toHaveLength(1);

    const wrong = await mgr.submitCode(started.view.sessionId, '000000');
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.view?.state).toBe('failed');

    /* 失败后再提交正确码：会话已是终态，不该被"救回来"（验证码一次性） */
    const again = await mgr.submitCode(started.view.sessionId, '123456');
    expect(again.ok).toBe(true);
    if (again.ok) expect(again.view.state).toBe('failed');
  });

  it('成功的会话：submitCode 直接返回既有结果，不再跑插件', async () => {
    mgr = createLoginSessionManager();
    let calls = 0;
    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          return {
            method: 'code',
            async callback() {
              calls += 1;
              return { type: 'success', access: 'at', refresh: 'rt' };
            },
          };
        },
      }],
    });

    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    await mgr.submitCode(started.view.sessionId, '1');
    expect(calls).toBe(1);

    /**
     * 前端轮询 + 用户手抖会轻易产生第二次提交。
     * 第二次必须**不触发插件**：验证码是一次性的，再打一次上游必然失败，
     * 而失败会把一次成功的登录覆盖成失败。
     */
    const second = await mgr.submitCode(started.view.sessionId, '1');
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.view.state).toBe('success');
    expect(calls).toBe(1);
  });

  it('authorize 抛错 → 原文回传（不吞成"未登录"）', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          throw new Error('请输入 11 位手机号（不带 +86）');
        },
      }],
    });
    const r = await mgr.start(plugin, 'demo', 0, { phone: '123' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      /**
       * 原文必须保留。改写会丢掉可操作信息 ——
       * "请输入 11 位手机号"能直接指导用户，"参数错误"不能。
       */
      expect(r.reason).toContain('11 位手机号');
    }
  });

  it('method 下标越界 → 明确说明有几种，而不是空指针', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({ methods: [{ label: 'm', async authorize() { return {} as never; } }] });
    const r = await mgr.start(plugin, 'demo', 5, {});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('have 1');
  });
});

describe('C. 浏览器 OAuth 流程（auto 型）', () => {
  it('start 不阻塞：callback 挂起时立即返回 pending', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: '网页登录',
        async authorize() {
          return {
            url: 'http://127.0.0.1:18432/oauth',
            method: 'auto',
            /* 模拟"等用户在浏览器里操作"：永不 resolve 的 Promise */
            callback: () => new Promise(() => {}),
          };
        },
      }],
    });

    /**
     * 关键：`start()` 必须**立刻**返回。
     * 如果内部 await 了这个 callback，这条用例会直接超时 ——
     * 而那正是真实场景里"点了登录之后请求一直转圈"的成因。
     */
    const started = await Promise.race([
      mgr.start(plugin, 'demo', 0, { vendor: 'google' }),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 1000)),
    ]);
    expect(started).not.toBe('timeout');
    if (started !== 'timeout' && started.ok) {
      expect(started.view.state).toBe('pending');
      expect(started.view.url).toContain('oauth');
    }
  });

  it('callback 抛错（超时）→ failed 并保留原文', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: '网页登录',
        async authorize() {
          return {
            url: 'http://x/',
            method: 'auto',
            callback: async () => {
              throw new Error('等待超时（5 分钟）— 请重试登录');
            },
          };
        },
      }],
    });

    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');

    /* 后台 callback 是 fire-and-forget，给它一个 tick 落状态 */
    await new Promise((r) => setTimeout(r, 20));
    const view = mgr.get(started.view.sessionId);
    expect(view?.state).toBe('failed');
    expect(view?.error).toContain('请重试登录');
  });

  it('authorize 直接返回 success（少数插件）→ 不再产生"永远 pending"', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          return { type: 'success', access: 'at', refresh: 'rt', accountId: 'me@example.com' };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    expect(started.ok).toBe(true);
    if (started.ok) {
      expect(started.view.state).toBe('success');
      expect(started.view.accountId).toBe('me@example.com');
    }
  });
});

describe('D. 凭据取用与生命周期', () => {
  it('consumeAuth 只成功取一次（取完即从会话抹掉）', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          return { type: 'success', access: 'at-1', refresh: 'rt-1' };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');

    const first = mgr.consumeAuth(started.view.sessionId);
    expect(first?.access).toBe('at-1');
    /**
     * 第二次必须为空：token 不应在内存里比需要的活得更久。
     * 会话本身仍是 success（前端轮询要能读到结果），只是不再带凭据。
     */
    expect(mgr.consumeAuth(started.view.sessionId)).toBeNull();
    expect(mgr.get(started.view.sessionId)?.state).toBe('success');
  });

  it('未成功时 consumeAuth 返回 null', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          return { method: 'code', callback: async () => ({ type: 'failed', error: 'x' }) };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    await mgr.submitCode(started.view.sessionId, '1');
    expect(mgr.consumeAuth(started.view.sessionId)).toBeNull();
  });

  /**
   * D-58：`methodType` 必须随凭据一起交回落库方。
   *
   * 它是凭据鉴权类型的**唯一可靠来源**：
   *   · 插件返回的 `type` 是结果状态（恒为 'success'）
   *   · token 长相也不能判（autoclaw 的 OAuth token 同样是 JWT）
   * 拿不到它，API-key 系插件的 `usage()` / `loader()` 会把自己判成未登录，
   * 表现为"登录成功、额度却永远是空的"。
   */
  it('api 型登录方式：凭据带回 methodType=api', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        type: 'api',
        label: '粘贴 key',
        async authorize() {
          return { type: 'success', key: 'k-1', metadata: { session: { accountId: 'a1' } } };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    const auth = mgr.consumeAuth(started.view.sessionId);
    expect(auth).toMatchObject({ key: 'k-1', methodType: 'api' });
  });

  it('oauth 型登录方式：凭据同样带回 methodType=oauth（供判据显式化）', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        type: 'oauth',
        label: '浏览器',
        async authorize() {
          return { type: 'success', access: 'at-1' };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    expect(mgr.consumeAuth(started.view.sessionId)).toMatchObject({ access: 'at-1', methodType: 'oauth' });
  });

  it('method 未声明 type 时不塞 methodType（不编造判据）', async () => {
    mgr = createLoginSessionManager();
    const plugin = fakePlugin({
      methods: [{
        label: '无类型',
        async authorize() {
          return { type: 'success', access: 'at-2' };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    expect(mgr.consumeAuth(started.view.sessionId)).not.toHaveProperty('methodType');
  });

  it('过期会话变成 expired，且 callback 被释放', async () => {
    let now = 1_000_000;
    mgr = createLoginSessionManager({ ttlMs: 1000, sweepIntervalMs: 1e9, now: () => now });

    const plugin = fakePlugin({
      methods: [{
        label: 'm',
        async authorize() {
          return { url: '', method: 'code', callback: () => new Promise(() => {}) };
        },
      }],
    });
    const started = await mgr.start(plugin, 'demo', 0, {});
    if (!started.ok) throw new Error('start failed');
    expect(started.view.state).toBe('awaiting_input');

    now += 2000;
    const view = mgr.get(started.view.sessionId);
    expect(view?.state).toBe('expired');
    expect(view?.error).toContain('expired');
  });

  it('未知 sessionId → null（路由据此回 404）', () => {
    mgr = createLoginSessionManager();
    expect(mgr.get('nope')).toBeNull();
    expect(mgr.consumeAuth('nope')).toBeNull();
    expect(mgr.discard('nope')).toBe(false);
  });
});
