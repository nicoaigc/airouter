/**
 * 多 provider 插件的加载与分发（D-31）。
 *
 * ── 这组测试针对一个真实缺陷 ──
 * magpie 的插件包常常为**每个 provider 导出一个独立工厂**：
 *
 *   export const AutoclawAuthPlugin   = make({ providerId: 'autoclaw',    loginMethod: 网页OAuth })
 *   export const AutoclawCnAuthPlugin = make({ providerId: 'autoclaw-cn', loginMethod: 手机验证码 })
 *
 * 旧实现 `pickPluginExport` 只挑**一个**工厂并只实例化它，于是：
 *   - 国际版能登录，国内版 `methods` 永远为空
 *   - 更糟的是数据面：拿国际版的 loader 去投递国内版请求 → 发到错误 host
 *     症状是"token 无效"，而 token 完全正常
 *
 * 这类失效极难自查：插件加载成功、日志说 OK、只有一个 provider 用不了。
 */
import { describe, it, expect } from 'vitest';
import {
  pickPluginExports,
  LoginSessionManager,
  type LoadedRuntimePlugin,
  type RuntimePluginInstance,
} from '@airouter/plugins';

/** 造一个"每个 provider 一个工厂"的模块 */
function twoProviderModule(): Record<string, unknown> {
  const make = (provider: string, loginLabel: string) =>
    async () => ({
      auth: {
        provider,
        methods: [{ type: 'oauth', label: loginLabel, async authorize() { return {} as never; } }],
        async loader(getAuth: () => Promise<unknown>) {
          const a = (await getAuth()) as { access?: string } | undefined;
          if (!a?.access) return {};
          return {
            baseURL: `https://${provider}.example.com`,
            fetch: async () => new Response(JSON.stringify({ provider })),
          };
        },
      },
    });
  return {
    AutoclawAuthPlugin: make('autoclaw', '国际版网页登录'),
    AutoclawCnAuthPlugin: make('autoclaw-cn', '国内版手机验证码'),
    _internal: { helper: 1 },
  };
}

describe('A. pickPluginExports：按 provider 各挑一个', () => {
  it('两个 provider 各自命中对应的命名导出', () => {
    const picked = pickPluginExports(twoProviderModule(), ['autoclaw', 'autoclaw-cn']);
    expect([...picked.keys()]).toEqual(['autoclaw', 'autoclaw-cn']);
    /* 两个值必须是不同的工厂，不能都指向同一个 */
    expect(picked.get('autoclaw')).not.toBe(picked.get('autoclaw-cn'));
  });

  it('下划线开头的测试辅助不被当作插件', () => {
    /**
     * AutoClaw 导出了 `_internal`，里面是几十个测试工具。
     * 把它的某个函数当插件调用会得到一个形状完全不对的对象，
     * 而错误信息通常只说 "auth 不存在"。
     */
    const picked = pickPluginExports(twoProviderModule(), ['_internal']);
    expect(picked.size).toBe(0);
  });

  it('provider 名里的连字符/下划线/点都参与驼峰化', () => {
    const mod = {
      FooBarAuthPlugin: async () => ({ auth: { provider: 'foo' } }),
      QuxQuuxAuthPlugin: async () => ({ auth: { provider: 'qux' } }),
    };
    /* 'foo_bar' → 'FooBarAuthPlugin' */
    const picked = pickPluginExports(mod, ['foo_bar', 'qux.quux']);
    expect(picked.has('foo_bar')).toBe(true);
    expect(picked.has('qux.quux')).toBe(true);
  });

  it('只有一个 provider 且导出名不规范时，退回单选逻辑（不把老插件搞挂）', () => {
    const mod = { weirdName: async () => ({ auth: { provider: 'demo' } }) };
    const picked = pickPluginExports(mod, ['demo']);
    expect(picked.size).toBe(1);
    expect(picked.has('demo')).toBe(true);
  });

  it('声明了 3 个 provider 但只有 2 个有工厂：缺失的那个不出现，已有的仍返回', () => {
    /**
     * 部分失败不该整体失败：少一个 provider 只是少一个可选通道，
     * 而整体失败会让另外两个本来能用的也一起消失。
     */
    const mod = {
      AaaAuthPlugin: async () => ({ auth: { provider: 'aaa' } }),
      BbbAuthPlugin: async () => ({ auth: { provider: 'bbb' } }),
    };
    const picked = pickPluginExports(mod, ['aaa', 'bbb', 'ccc']);
    expect([...picked.keys()].sort()).toEqual(['aaa', 'bbb']);
  });

  it('完全找不到工厂时返回空 Map（由调用方转成 no_plugin_export）', () => {
    const picked = pickPluginExports({ foo: 1, bar: 'x' }, ['demo']);
    expect(picked.size).toBe(0);
  });

  /**
   * ── D-51：复合词大小写 + 前缀包含，会让两个 provider 抢同一个工厂 ──
   *
   * workbuddy 的真实形状：导出 `WorkBuddyAuthPlugin` / `WorkBuddyAIAuthPlugin`
   * （`WorkBuddy` 按词界大写了 B），而 provider id 是 `workbuddy` /
   * `workbuddy-ai`（全小写）。
   *
   * `provider.split` 只把每段首字母大写 → `Workbuddy`，与实际导出
   * 差一个 B 的大小写，严格比较失败 → 掉进宽松匹配。
   *
   * 宽松匹配当时的两个缺陷，这里各钉一条：
   * ① 没有排除"已被别的 provider 拿走"的工厂
   * ② 没有在多候选中选最短的（`WorkBuddy` 前缀也是 `WorkBuddyAI` 的前缀）
   *
   * 两者叠加的后果极隐蔽：`workbuddy` 拿到 `WorkBuddyAIAuthPlugin`，
   * 该实例自称 `workbuddy-ai`，`methodsOf` 严格比对返回空 →
   * 界面显示"这个通道不能登录"，而代码、清单、账号全都是对的。
   */
  it('复合词大小写不同时精确匹配必须忽略大小写（workbuddy 的真实形状）', () => {
    const cn = async () => ({ auth: { provider: 'workbuddy', methods: [{ label: 'cn' }] } });
    const ai = async () => ({ auth: { provider: 'workbuddy-ai', methods: [{ label: 'ai' }] } });
    /** 注意键顺序：AI 版在前 —— 这正是真实模块的导出顺序 */
    const mod = { WorkBuddyAIAuthPlugin: ai, WorkBuddyAuthPlugin: cn };

    const picked = pickPluginExports(mod, ['workbuddy', 'workbuddy-ai']);
    expect(picked.get('workbuddy')).toBe(cn);
    expect(picked.get('workbuddy-ai')).toBe(ai);
  });

  /**
   * ── D-51：前缀包含 + 键顺序，会让两个 provider 抢同一个工厂 ──
   *
   * 两个独立缺陷叠在一起才是真实现象：
   * ① **精确匹配大小写敏感**：provider `workbuddy` 驼峰化成 `Workbuddy`，
   *    而真实导出是 `WorkBuddyAuthPlugin`（B 也大写，作者按词界写的），
   *    严格相等落空 → 掉进宽松匹配。
   * ② **宽松匹配不排除已占用的工厂**：`WorkBuddy` 是 `WorkBuddyAI` 的前缀，
   *    于是 `workbuddy` 先抢走了 `WorkBuddyAIAuthPlugin`（模块导出顺序里它在前面），
   *    后一个 provider 拿到同一个工厂。
   *
   * 结果：两个通道各自加载了**同一个** AI 版实例，国内版 `auth.provider`
   * 实际是 `workbuddy-ai`，`methodsOf` 严格比对返回空 —— 界面显示
   * "这个通道不能登录"，而代码、清单、账号全都是对的。
   */
  it('复合词大小写不同时，精确匹配必须忽略大小写（workbuddy 的真实形状）', () => {
    const cn = async () => ({ auth: { provider: 'workbuddy', methods: [{ label: 'cn' }] } });
    const ai = async () => ({ auth: { provider: 'workbuddy-ai', methods: [{ label: 'ai' }] } });
    /** 键顺序照抄真实模块：AI 版在前，这正是当年挑错的触发条件 */
    const mod = { WorkBuddyAIAuthPlugin: ai, WorkBuddyAuthPlugin: cn };

    const picked = pickPluginExports(mod, ['workbuddy', 'workbuddy-ai']);
    expect(picked.get('workbuddy')).toBe(cn);
    expect(picked.get('workbuddy-ai')).toBe(ai);
  });

  it('宽松匹配不会把同一个工厂分给两个 provider', () => {
    /**
     * 强制走宽松匹配（没有 `FooAuthPlugin` 这种精确名），且两个候选
     * 互为前缀包含 —— `foo` 的 camel `Foo` 同时匹配 `FooPlugin` 与 `FoobarPlugin`。
     * 无论清单顺序如何，两个 key 都不能指向同一个函数。
     */
    const foo = async () => ({ auth: { provider: 'foo' } });
    const foobar = async () => ({ auth: { provider: 'foobar' } });
    const mod = { FooPlugin: foo, FoobarPlugin: foobar };

    for (const order of [['foo', 'foobar'], ['foobar', 'foo']] as const) {
      const picked = pickPluginExports(mod, [...order]);
      expect(picked.get('foo')).toBeDefined();
      expect(picked.get('foobar')).toBeDefined();
      expect(picked.get('foo')).not.toBe(picked.get('foobar'));
    }
  });

  /**
   * "排除已占用"这一道防线的**唯一**不可替代场景。
   *
   * 前一条测试其实被"取最短"一并救活了（`foo` 取短的那个就对了），
   * 所以删掉排除逻辑它照样绿。真正需要排除的是：两个 provider 的候选
   * **长度相同**、且都只因同一个导出名而命中。
   *
   *   provider `a`  → camel `A`  → 命中 AbPlugin / AxPlugin（同长，取 AbPlugin）
   *   provider `ab` → camel `Ab` → 只命中 AbPlugin
   *   → 两个都拿 AbPlugin：`ab` 通道实际跑的是 `a` 的实例
   *
   * 排除之后 `ab` 拿不到候选（另一个 AxPlugin 不匹配它的前缀），
   * 于是它干脆不出现 —— 这比"悄悄用错实例"好得多：调用方会报
   * `no_plugin_export`，使用者立刻知道清单里的 provider 名有问题。
   */
  it('长度相同的候选被别的 provider 抢占后，宁可不分配也不复用', () => {
    const ab = async () => ({ auth: { provider: 'a' } });
    const ax = async () => ({ auth: { provider: 'x' } });
    const mod = { AbPlugin: ab, AxPlugin: ax };

    const picked = pickPluginExports(mod, ['a', 'ab']);
    /** `a` 正常拿到 AbPlugin */
    expect(picked.get('a')).toBe(ab);
    /** `ab` 不能拿到同一个实例 */
    expect(picked.get('ab')).not.toBe(ab);
    expect(picked.get('ab')).not.toBe(ax);
  });
});

describe('B. methodsOf：每个 provider 看到自己的登录方式', () => {
  /** 构造一个已加载的多 provider 插件 */
  function loaded(): LoadedRuntimePlugin {
    const global = {
      auth: {
        provider: 'autoclaw',
        methods: [{ type: 'oauth', label: '国际版网页登录' }],
      },
    } as unknown as RuntimePluginInstance;
    const cn = {
      auth: {
        provider: 'autoclaw-cn',
        methods: [{ type: 'oauth', label: '国内版手机验证码' }],
      },
    } as unknown as RuntimePluginInstance;
    return {
      id: 'autoclaw',
      providers: ['autoclaw', 'autoclaw-cn'],
      sha256: 'a'.repeat(64),
      /* instance 只是"第一个"的便捷引用，逐 provider 逻辑必须看 perProvider */
      instance: global,
      perProvider: new Map([
        ['autoclaw', global],
        ['autoclaw-cn', cn],
      ]),
      providerMismatch: [],
    };
  }

  it('国内版拿到的是手机验证码，不是国际版的网页登录', () => {
    /**
     * 这条是本轮最核心的回归：旧实现这里必然拿到空数组，
     * 于是"国内版无法登录"——而插件本身完全支持。
     */
    const methods = LoginSessionManager.methodsOf(loaded(), 'autoclaw-cn');
    expect(methods).toHaveLength(1);
    expect(methods[0]!.label).toBe('国内版手机验证码');
  });

  it('国际版拿到自己的方法，两者不串味', () => {
    const methods = LoginSessionManager.methodsOf(loaded(), 'autoclaw');
    expect(methods[0]!.label).toBe('国际版网页登录');
  });

  it('未声明的 provider 返回空（不能"借"别的方法）', () => {
    expect(LoginSessionManager.methodsOf(loaded(), 'nope')).toEqual([]);
  });

  it('工厂自称的 provider 与请求的不一致时返回空', () => {
    /**
     * 防"插件内部写错 providerId"：若拿 cn 的方法去登 autoclaw，
     * 凭据会被存到错误的名下，后续投递必然 401。
     */
    const wrong = {
      auth: { provider: 'something-else', methods: [{ type: 'oauth', label: 'x' }] },
    } as unknown as RuntimePluginInstance;
    const p: LoadedRuntimePlugin = {
      id: 'p', providers: ['demo'], sha256: '', instance: wrong,
      perProvider: new Map([['demo', wrong]]),
    /** D-51：夹具里默认"名字对得上"，需要测不一致时用例自己传 */
    providerMismatch: [],
    };
    expect(LoginSessionManager.methodsOf(p, 'demo')).toEqual([]);
  });
});
