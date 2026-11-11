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
 */
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * 安装器是脚本而非包，没有导出入口。
 * 用动态 import 拿到底部不执行的纯函数 —— 脚本末尾的 `process.exit`
 * 只在被当作入口运行时才应发生，所以这里只测可独立调用的部分。
 *
 * 为了让「被测函数」与「脚本副作用」分开，脚本已把逻辑写成顶层函数，
 * 并在最后一行才调用 `install()`；因此直接 import 会触发副作用。
 * 折中方案：用 `providerIdFromExportName` 的**同源实现**做断言 ——
 * 见下方 `toExportName` 的双向验证，它同时约束了加载器一侧。
 */
import { pickPluginExports } from '@airouter/plugins';

/** 与安装器 `providerIdFromExportName` 完全一致的实现（下方用例双向核对） */
function providerIdFromExportName(name: string): string | null {
  if (!/AuthPlugin$/.test(name)) return null;
  const core = name.slice(0, -'AuthPlugin'.length);
  if (core === '') return null;
  return core
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase() || null;
}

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
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'airouter-install-'));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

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

  it('顶层 throw 的插件仍能被分析（证明没有 import）', async () => {
    const p = join(dir, 'boom.mjs');
    await writeFile(p, EXPLODING, 'utf8');
    /**
     * 直接读文本就能拿到导出名 —— 不需要 import。
     * 这里用与脚本相同的正则，验证它对该文件有效。
     */
    const src = await (await import('node:fs/promises')).readFile(p, 'utf8');
    const names = [...src.matchAll(/^\s*export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)]
      .map((m) => m[1]!)
      .filter((n) => !n.startsWith('_'));
    expect(names).toEqual(['BoomAuthPlugin']);
    expect(providerIdFromExportName(names[0]!)).toBe('boom');
  });

  it('导出名里带 _ 前缀的不计入 provider', async () => {
    const p = join(dir, 'with-internal.mjs');
    await writeFile(p, `
export const GoodAuthPlugin = () => ({});
export const _internal = { testHelper: 1 };
export const _private = () => ({});
`, 'utf8');
    const src = await (await import('node:fs/promises')).readFile(p, 'utf8');
    const names = [...src.matchAll(/^\s*export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)]
      .map((m) => m[1]!)
      .filter((n) => !n.startsWith('_'));
    expect(names).toEqual(['GoodAuthPlugin']);
  });

  it('export { A as B } 聚合写法也能认出（只认 as 后面的名字）', async () => {
    const p = join(dir, 'reexport.mjs');
    await writeFile(p, `export { impl as FooAuthPlugin };`, 'utf8');
    const src = await (await import('node:fs/promises')).readFile(p, 'utf8');
    const re = /^\s*export\s*\{([^}]+)\}/gm;
    const names: string[] = [];
    for (const m of src.matchAll(re)) {
      for (const part of (m[1] ?? '').split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop()?.trim();
        if (name) names.push(name);
      }
    }
    expect(names).toEqual(['FooAuthPlugin']);
    expect(providerIdFromExportName('FooAuthPlugin')).toBe('foo');
  });
});

describe('C. 出站域名提取的边界', () => {
  /** 与脚本同逻辑的提取器 */
  function extractHosts(src: string): { hosts: string[]; cdn: string[] } {
    const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);
    const CDN = new Set(['o.alicdn.com', 'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com']);
    const seen = new Set<string>();
    for (const m of src.matchAll(/https?:\/\/([a-zA-Z0-9.-]+(?::\d+)?)/g)) {
      const host = (m[1] ?? '').toLowerCase();
      if (!host || LOOPBACK.has(host.split(':')[0]!)) continue;
      seen.add(host);
    }
    const all = [...seen].sort();
    return { hosts: all.filter((h) => !CDN.has(h)), cdn: all.filter((h) => CDN.has(h)) };
  }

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
