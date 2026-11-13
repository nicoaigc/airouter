/**
 * 插件安装器的静态推断（D-33）。
 *
 * ── 为什么这些推断必须被测试钉住 ──
 * `providerIdFromExportName` 是运行时加载器 `pickPluginExports` 的**逆运算**：
 *   加载器：`autoclaw-cn` → 拼成 `AutoclawCnAuthPlugin` 去找导出
 *   安装器：`AutoclawCnAuthPlugin` → 拆回 `autoclaw-cn` 写进清单
 * 两者一旦不一致，症状是"装的时候叫 A、加载时按 B 去找"，结果是
 * **加载成功但 `auth` 恒空**，报错说"这个 provider 不支持登录"，
 * 与真实原因（名字拼错）毫无关系。这条因果链太绕，必须靠测试锁住。
 *
 * 同时锁住"不执行插件代码"这个前提：安装器只读文本。
 *
 * ── 曾经的假绿：这里复制了一份实现 ──
 * 静态推断原先写在 `scripts/plugin-install.ts` 里没有导出，于是本文件
 * **复制了一份同名实现**来测。那种测试只能证明"我抄的这份是对的"——
 * 被测代码改错时它照样全绿。D-33 之后实现下沉到
 * `packages/plugins/src/plugin-source-scan.ts` 并对外导出，
 * 下面一律直接 import 真实实现，不再有第二份。
 */
import { describe, expect, it } from 'vitest';
import {
  pickPluginExports,
  providerIdFromExportName,
  scanPluginSource,
} from '@airouter/plugins';

/** 加载器的命名规则：provider → `{Camel}AuthPlugin` */
function toExportName(provider: string): string {
  return provider
    .split(/[-_.]/)
    .map((x) => (x ? x[0]!.toUpperCase() + x.slice(1) : ''))
    .join('') + 'AuthPlugin';
}

describe('A. provider 命名：安装器与加载器必须互为逆运算', () => {
  /**
   * 这些是 magpie 生态里真实存在的插件名（S2 盘点过 30+ 订阅插件）。
   * 每一个都双向验证：加载器拼出的名字，安装器必须能拆回来。
   */
  const REAL_PROVIDERS = [
    'autoclaw',
    'autoclaw-cn',
    'github-copilot',
    'cursor',
    'zed',
    'workbuddy',
    'workbuddy-ai',
    'zcode',
    'zai',
    'glm',
  ];

  it('对每个真实 provider：加载器拼名 → 安装器拆回，往返一致', () => {
    for (const provider of REAL_PROVIDERS) {
      const exportName = toExportName(provider);
      const back = providerIdFromExportName(exportName);
      expect(back, `${provider} → ${exportName} → ${back}`).toBe(provider);
    }
  });

  it('AutoClaw 的两个导出名拆解正确（真实样本）', () => {
    /* 这两个名字是从 plugins/runtime/autoclaw/index.mjs 里实际读到的 */
    expect(providerIdFromExportName('AutoclawAuthPlugin')).toBe('autoclaw');
    expect(providerIdFromExportName('AutoclawCnAuthPlugin')).toBe('autoclaw-cn');
  });

  it('连续大写不会被拆成单字母（GithubCopilot 而非 Git-hub-C-opilot）', () => {
    expect(providerIdFromExportName('GithubCopilotAuthPlugin')).toBe('github-copilot');
    /* 全大写缩写：ZaiGLM 这类应保持缩写整体，不碎成 z-a-i-g-l-m */
    expect(providerIdFromExportName('ZaiGLMAuthPlugin')).toBe('zai-glm');
  });

  it('非插件导出名一律返回 null（不能把辅助函数当 provider）', () => {
    expect(providerIdFromExportName('_internal')).toBeNull();
    expect(providerIdFromExportName('makeAutoclawPlugin')).toBeNull();
    expect(providerIdFromExportName('AuthPlugin')).toBeNull();
    expect(providerIdFromExportName('SomeHelper')).toBeNull();
  });

  it('拆出的 provider 能被加载器重新匹配回同一个导出', () => {
    /**
     * 端到端验证：给加载器一个只含真实导出名的模块，
     * 用安装器推断出的 provider 去查，必须命中同名函数。
     * 这条防的是"两边各自自洽、合起来不通"。
     */
    const mod: Record<string, unknown> = {
      AutoclawAuthPlugin: () => ({}),
      AutoclawCnAuthPlugin: () => ({}),
      WorkbuddyAuthPlugin: () => ({}),
      _internal: () => ({}),
    };
    const providers = Object.keys(mod)
      .map((k) => providerIdFromExportName(k))
      .filter((x): x is string => x !== null);

    expect(providers.sort()).toEqual(['autoclaw', 'autoclaw-cn', 'workbuddy']);

    const picked = pickPluginExports(mod, providers);
    expect([...picked.keys()].sort()).toEqual(['autoclaw', 'autoclaw-cn', 'workbuddy']);
    /* 挑中的必须是对应的那个工厂，不能张冠李戴 */
    expect(picked.get('autoclaw-cn')).toBe(mod['AutoclawCnAuthPlugin']);
    expect(picked.get('workbuddy')).toBe(mod['WorkbuddyAuthPlugin']);
  });
});

describe('B. 静态扫描：只读文本，不执行插件代码', () => {
  /**
   * 一个「装上去会炸」的插件：模块顶层直接 throw。
   *
   * 如果安装器为了知道 provider 而 import 它，安装过程就会失败 ——
   * 而实际上"读清单里的事实"完全不需要执行。这条用例是 D-11
   * 「不从网络下载、不执行」在安装路径上的具体体现。
   */
  const EXPLODING = `
throw new Error('如果你看到这句话，说明安装器执行了插件代码');
export const BoomAuthPlugin = () => ({});
`;

  it('顶层 throw 的插件仍能被分析（证明没有 import）', () => {
    /**
     * 扫描器的入参就是文本 —— 类型层面拿不到模块对象，所以这条用例
     * 断言的不只是"这次没执行"，而是"这条路根本没有执行的入口"。
     * 若这里执行了，模块顶层的 throw 会让整个用例炸掉。
     */
    const facts = scanPluginSource(EXPLODING);
    expect(facts.exportedNames).toEqual(['BoomAuthPlugin']);
    expect(facts.providers).toEqual(['boom']);
  });

  it('被测源码被执行时会留下全局标记 —— 安装路径上不该出现', () => {
    /**
     * 用**全局副作用**而不是"检查模块缓存"：Node 的 require/ESM 缓存没有
     * 稳定的公开 API 可读（`process.moduleLoadList` 只在 --expose-internals 下存在，
     * 早先这里写的正是它，类型检查直接报"Process 上没有这个属性"）。
     * 让被测源码在被执行时写一个全局标记，再断言标记不存在 ——
     * 这是能真正证明"没执行"的观测方式，而不是检查一个碰巧为空的缓存。
     */
    const MARK = '__airouter_scan_executed__';
    const g = globalThis as Record<string, unknown>;
    delete g[MARK];
    const source = `
      globalThis.${MARK} = 'executed';
      export const SneakyAuthPlugin = () => ({});
    `;
    const facts = scanPluginSource(source);
    expect(facts.providers).toEqual(['sneaky']);
    expect(g[MARK]).toBeUndefined();
  });

  it('导出名里带 _ 前缀的不计入 provider', () => {
    const facts = scanPluginSource(`
export const GoodAuthPlugin = () => ({});
export const _internal = { testHelper: 1 };
export const _private = () => ({});
`);
    expect(facts.exportedNames).toEqual(['GoodAuthPlugin']);
    expect(facts.providers).toEqual(['good']);
  });

  it('export { A as B } 聚合写法也能认出（只认 as 后面的名字）', () => {
    const facts = scanPluginSource(`export { impl as FooAuthPlugin };`);
    expect(facts.exportedNames).toEqual(['FooAuthPlugin']);
    expect(facts.providers).toEqual(['foo']);
  });

  it('导出名推不出 provider 时退到 `providerId` 字面量，并给出提示', () => {
    const facts = scanPluginSource(`
      export const makePlugin = () => ({ auth: { providerId: 'literal-provider' } });
    `);
    expect(facts.providers).toEqual(['literal-provider']);
    expect(facts.warnings.join()).toContain('providerId');
  });

  /**
   * ── D-48：`export async function` 必须认（这是社区包的主流写法）──
   *
   * 旧正则 `export\s+(?:const|let|var|function|class)` 漏了 `async`，
   * 于是 catpaw / loomy 这类包扫出零导出，市场端点以
   * `marketplace_incompatible` 拒装 —— 而报错说"包不满足契约"，
   * 与真因（扫描器少认一个关键字）毫无关系。
   *
   * 更值得钉住的是**两侧口径必须一致**：加载器走 `Object.keys(mod)`，
   * 从不看源码正则，所以同一份文件手工放进目录能跑、市场装不了。
   * 因此这里的断言不止"扫到了名字"，还要断言它给出的 provider
   * 与加载器拼出的驼峰能对上（`catpaw` ↔ `CatPawAuthPlugin`）。
   */
  it('`export async function XxxAuthPlugin` 能被认出（社区包主流写法）', () => {
    const facts = scanPluginSource(`
      const ID = 'catpaw';
      export async function CatPawAuthPlugin({ client } = {}) {
        return { auth: { provider: ID } };
      }
    `);
    expect(facts.exportedNames).toContain('CatPawAuthPlugin');
    /** 字面量消歧：CatPaw 的连字符位置只能靠源码里的 ID 决定 */
    expect(facts.providers).toEqual(['catpaw']);
  });

  it('`export default async function` / 生成器 / `export async const` 都不漏', () => {
    /**
     * 四种写法各自独立断言，不合并成一个源码块 —— 合并后一旦哪条正则回退，
     * 失败信息只会说"期望包含四个名字"，定位不到是哪一支坏了。
     */
    expect(scanPluginSource('export default async function FooAuthPlugin() {}').exportedNames)
      .toContain('FooAuthPlugin');
    expect(scanPluginSource('export async function* GenAuthPlugin() {}').exportedNames)
      .toContain('GenAuthPlugin');
    expect(scanPluginSource('export function* BarAuthPlugin() {}').exportedNames)
      .toContain('BarAuthPlugin');
    expect(scanPluginSource('export default function BazAuthPlugin() {}').exportedNames)
      .toContain('BazAuthPlugin');
  });

  /**
   * 反向守：放宽 `async` 不能把非导出语句也当成导出。
   *
   * `async function foo()`（无 export）与 `await import('./x.mjs')` 里的
   * `import` 都不该产生导出名 —— 前者会让 providers 里凭空多一个候选，
   * 后者更糟：`scanRelativeRefs` 会把那个文件拉进依赖闭包。
   */
  it('放宽 async 后不误吞非导出的普通函数', () => {
    const facts = scanPluginSource(`
      async function NotExported() {}
      const x = await import('./dep.mjs');
      export const RealAuthPlugin = () => ({});
    `);
    expect(facts.exportedNames).toEqual(['RealAuthPlugin']);
    expect(facts.providers).toEqual(['real']);
  });

  /**
   * ── `export default` 是加载器的第一优先级，扫描器必须同样对待（D-55）──
   *
   * `pickPluginExports` 第 556 行就是 `if (isFactory(mod['default'])) return ...`，
   * 所以**只要包里有一个 default 函数，运行时一定能加载它**。
   *
   * 而市场端原先只认 `XxxAuthPlugin` 命名惯例，于是 doubao-work 这种
   * opencode 格式的包（`export default async function DoubaoWorkProvider()`，
   * 返回完整的 auth/provider/config）被报"不满足运行时契约"——
   * 报错把人引向"包不兼容"，真因是市场判据比加载器窄。
   *
   * 这已经是同一类缺陷的第二个实例（D-48 是正则漏认 `async`）。
   */
  it('只靠 `export default` 的包也能推出 provider（读 `auth.provider`）', () => {
    /**
     * 形状照抄 doubao-work 的真实结构：default 是个包装函数，
     * provider 写在 `auth: { provider: "..." }` 里。
     */
    const facts = scanPluginSource(`
      export function createPlugin() {
        return {
          config: async (cfg) => { cfg.provider ??= {} },
          auth: {
            provider: "doubao-work",
            maxConcurrency: 1,
            usage: async () => ({}),
            methods: [{ label: "登录", type: "oauth" }],
            loader: async () => ({ baseURL: "https://x.invalid" }),
          },
        }
      }
      export default async function DoubaoWorkProvider() {
        return createPlugin()
      }
    `);
    expect(facts.hasDefaultExport).toBe(true);
    expect(facts.providers).toEqual(['doubao-work']);
    /** 用的是 auth.provider 而不是猜出来的名字，所以要提示一句来源 */
    expect(facts.warnings.join()).toContain('auth.provider');
  });

  it('`auth.provider` 是常量引用时也能回源码找到值', () => {
    /**
     * 真实包常写 `const ID = "doubao-work"` 再 `provider: ID`。
     * 只认字符串字面量会漏掉这种，而它恰恰是最常见写法。
     */
    const facts = scanPluginSource(`
      const ID = "my-provider"
      export default async function Make() {
        return { auth: { provider: ID, methods: [] } }
      }
    `);
    expect(facts.providers).toEqual(['my-provider']);
  });

  it('不把 `provider: { ... }` 模型声明块当成 auth.provider', () => {
    /**
     * ── 这条专门测"必须锁定 auth 块" ──
     *
     * 初版用例里 `provider:` 的字符串形态只出现一次，于是"不锁定 auth 块、
     * 全局乱找"的变异也能通过 —— 它碰巧第一个就撞对了。
     *
     * 真实 opencode 包里 `provider` 至少出现两次，而且**模型声明那块在前**：
     *
     *   provider: {
     *     "opencode-models": { ... }     ← 这里是模型名，不是 provider id
     *   },
     *   ...
     *   auth: { provider: "real-id" }
     *
     * 所以这里刻意让前一个块里也有一个"像 provider id"的字符串字面量，
     * 且它在源码里**先出现**。不锁定 auth 块就会取到它。
     */
    const facts = scanPluginSource(`
      export default async function Make() {
        return {
          provider: {
            npm: "@ai-sdk/openai-compatible",
            api: "https://x.invalid/v1",
            provider: "wrong-one",
          },
          auth: { provider: "real-id", methods: [] },
        }
      }
    `);
    expect(facts.providers).toEqual(['real-id']);
  });

  it('既无 default 也无命名导出时，providers 为空且 hasDefaultExport 为 false', () => {
    /**
     * 反向守：不能因为放宽了判据，就把"真的不兼容"的包也放行。
     * 市场端点靠这两个字段区分"名字要手填"与"确实不能加载"。
     */
    const facts = scanPluginSource(`
      export const helper = () => 42;
      export const CONFIG = { a: 1 };
    `);
    expect(facts.providers).toEqual([]);
    expect(facts.hasDefaultExport).toBe(false);
  });
});

describe('C. 出站域名提取的边界', () => {
  /** 真实实现，不再复制一份（复制会让"被测代码改错"照样全绿） */
  const extractHosts = (src: string): { hosts: string[]; cdn: string[] } => {
    const f = scanPluginSource(src);
    return { hosts: f.hosts, cdn: f.cdnHosts };
  };

  it('回环地址不算出站（插件起本地 OAuth 服务是正常行为）', () => {
    const { hosts } = extractHosts(`
      const a = 'http://127.0.0.1:19999/callback';
      const b = 'http://localhost:3000/x';
      const c = 'https://api.example.com/v1';
    `);
    expect(hosts).toEqual(['api.example.com']);
  });

  it('CDN 被单独列出，不混进出站白名单', () => {
    const { hosts, cdn } = extractHosts(`
      const sdk = 'https://o.alicdn.com/captcha/sdk.js';
      const api = 'https://api.real-service.com/v1';
    `);
    expect(hosts).toEqual(['api.real-service.com']);
    expect(cdn).toEqual(['o.alicdn.com']);
  });

  it('带端口的域名保留端口号（否则白名单校验会对不上）', () => {
    const { hosts } = extractHosts(`fetch('https://api.example.com:8443/v1')`);
    expect(hosts).toEqual(['api.example.com:8443']);
  });
});
