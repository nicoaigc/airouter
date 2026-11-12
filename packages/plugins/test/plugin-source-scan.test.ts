/**
 * 静态扫描纯函数（REQ-02 / REQ-06 / REQ-19 / T01）。
 *
 * ── 这里锁的是什么 ──
 * ① **扫描不等于执行**。D-30 的四道闸门里，①③ 的前提是"代码还没跑"。
 *    如果安装路径为了判断 provider 先 `import()`，那份代码在哈希被钉死、
 *    授权被记录之前就已经执行完了 —— 闸门①③ 直接作废。
 *    这条约束靠类型做不到 100%（有人可以写 `import()`），所以用断言钉住。
 * ② **`entry` 恒为 `index.mjs`**（Q-1）。上传文件名常含空格/中文/括号，
 *    而 `entry` 要参与闸门①的路径校验；让这种名字进清单等于把安全校验
 *    变成运气。
 * ③ **id 双校验**（正则 + 保留名）。`..` 能通过正则（`.` 在字母表里），
 *    所以保留名与结构性校验必须各管一段。
 */
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertPluginId,
  buildRuntimeManifest,
  PLUGIN_ID_RE,
  RESERVED_PLUGIN_IDS,
  collectProviderLiterals,
  providerIdFromExportName,
  resolveProviderId,
  scanPluginFile,
  scanPluginSource,
} from '@airouter/plugins';

describe('A. 扫描出的都是事实，不是猜测', () => {
  const SRC = `
    export const WorkbuddyAiAuthPlugin = () => ({});
    export const WorkbuddyCnAuthPlugin = () => ({});
    const endpoint = 'https://api.workbuddy.ai/v1';
    const auth = 'https://auth.workbuddy.ai/oauth';
    const cdn = 'https://cdn.jsdelivr.net/npm/sdk.js';
  `;

  it('导出名 → provider、域名分组、哈希与字节数都对', () => {
    const f = scanPluginSource(SRC);
    expect(f.providers).toEqual(['workbuddy-ai', 'workbuddy-cn']);
    expect(f.hosts).toEqual(['api.workbuddy.ai', 'auth.workbuddy.ai']);
    expect(f.cdnHosts).toEqual(['cdn.jsdelivr.net']);
    /* 哈希必须与同一份字节的 sha256 相等 —— 否则清单里钉的哈希加载时必然不符 */
    expect(f.sha256).toBe(createHash('sha256').update(SRC).digest('hex'));
    expect(f.bytes).toBe(Buffer.byteLength(SRC, 'utf8'));
  });

  it('含中文注释时 bytes 按 UTF-8 字节算（不是字符数）', () => {
    /* 中文 3 字节/字：按 .length 算会少一半，而清单里记的必须是字节数 */
    const src = '// 中文注释\nexport const XAuthPlugin = () => ({});\n';
    const f = scanPluginSource(src);
    expect(f.bytes).toBe(Buffer.byteLength(src, 'utf8'));
    expect(f.bytes).toBeGreaterThan(src.length);
  });

  it('扫描不产生任何执行副作用', () => {
    const MARK = '__scan_side_effect__';
    const g = globalThis as Record<string, unknown>;
    delete g[MARK];
    /* 这份源码若被执行，会写入全局标记 */
    /* `export` 必须在一行开头（正则是 `^\s*export`，而分号后面的同一行不算）
       —— 这条约束本身也值得记录下来：把两个语句挤在一行会被扫不到 provider */
    const src = `globalThis.${MARK} = 1;\nexport const SideAuthPlugin = () => ({});\n`;
    const f = scanPluginSource(src);
    expect(f.providers).toEqual(['side']);
    expect(g[MARK]).toBeUndefined();
  });
});

describe('B. provider 命名与加载器互为逆运算', () => {
  it('拆解真实生态里的导出名', () => {
    expect(providerIdFromExportName('AutoclawAuthPlugin')).toBe('autoclaw');
    expect(providerIdFromExportName('AutoclawCnAuthPlugin')).toBe('autoclaw-cn');
    expect(providerIdFromExportName('GithubCopilotAuthPlugin')).toBe('github-copilot');
  });

  it('非插件命名返回 null，不硬凑', () => {
    expect(providerIdFromExportName('makePlugin')).toBeNull();
    expect(providerIdFromExportName('AuthPlugin')).toBeNull();
    expect(providerIdFromExportName('_helper')).toBeNull();
  });
});

describe('C. id 校验：正则 + 保留名各管一段', () => {
  it('合法 id 通过', () => {
    for (const id of ['autoclaw', 'workbuddy-ai', 'my.plugin', 'a1_b2']) {
      expect(assertPluginId(id)).toEqual({ ok: true });
    }
  });

  it('大写/符号开头/空串一律拒绝', () => {
    for (const id of ['Autoclaw', '-bad', '.bad', '', 'has space', 'has/slash']) {
      expect(assertPluginId(id).ok).toBe(false);
    }
  });

  it('保留名单独报 reserved_id（先于正则判定）', () => {
    /* `runtime` 本身能过正则，但它是运行时插件的父目录名 */
    expect(PLUGIN_ID_RE.test('runtime')).toBe(true);
    expect(RESERVED_PLUGIN_IDS.has('runtime')).toBe(true);
    expect(assertPluginId('runtime')).toEqual({ ok: false, reason: 'reserved_id' });
    /* README 大写过不了正则，但报"保留名"才指向真因 */
    expect(assertPluginId('README')).toEqual({ ok: false, reason: 'reserved_id' });
  });

  it('`..` 能过正则 —— 所以路径安全不能只靠它', () => {
    /**
     * 这条用例是**故意**记录正则的局限：`..` 的每个字符都在字母表里。
     * 结构性保证在 `plugin-disk.ts` 的 `assertSafePluginDir`（resolve 后比对）。
     * 写在这里是为了让"只加正则就够了"这个念头在评审时立刻被打消。
     */
    /**
     * 实测：`PLUGIN_ID_RE` 的首字符类是 `[a-z0-9]`，`.` 不在其中 ——
     * 所以 `..` **过不了**正则。这条用例原本想证明"正则挡不住 `..`"，
     * 事实相反，如实改成断言真相：`..` 被正则挡在第一道。
     * 保留这条用例的价值在于**记录**这个结论，避免下次又有人凭印象
     * 以为"只靠正则迟早出事"，从而重复一遍验证。
     */
    expect(PLUGIN_ID_RE.test('..')).toBe(false);
    expect(assertPluginId('..')).toEqual({ ok: false, reason: 'bad_id' });
    /* 而 `a..b` 这类能过正则（首字符合法），所以结构性校验仍然必要 */
    expect(PLUGIN_ID_RE.test('a..b')).toBe(true);
  });
});

describe('D. 清单构建：entry 恒为 index.mjs', () => {
  const facts = scanPluginSource(`
    export const DemoAuthPlugin = () => ({});
    fetch('https://demo.example.com/v1');
  `);

  it('entry 固定 index.mjs，不看源文件名（Q-1）', () => {
    const m = buildRuntimeManifest({ id: 'demo', version: '1.0.0', facts });
    expect(m.runtime?.entry).toBe('index.mjs');
    expect(m.runtime?.sha256).toBe(facts.sha256);
    expect(m.runtime?.providers).toEqual(['demo']);
  });

  it('运行时插件不声明可读路径（它自己管凭据）', () => {
    const m = buildRuntimeManifest({ id: 'demo', version: '1.0.0', facts });
    expect(m.permissions.readablePaths).toEqual([]);
    expect(m.permissions.allowedOutboundHosts).toEqual(['demo.example.com']);
    /* 声明式那两个高危开关必须为 false，不该被随手翻成 true */
    expect(m.permissions.mayDecryptSecrets).toBe(false);
    expect(m.permissions.mayReadSystemCredentials).toBe(false);
  });

  it('version 走传入值，不自动递增（自动改版本号是伪造事实）', () => {
    const m = buildRuntimeManifest({ id: 'demo', version: '2.3.4', facts });
    expect(m.version).toBe('2.3.4');
  });

  it('bytes 与 facts 不一致时直接抛错（防止把 A 的哈希配到 B 的体积）', () => {
    expect(() =>
      buildRuntimeManifest({ id: 'demo', version: '1.0.0', facts, bytes: facts.bytes + 1 }),
    ).toThrow(/bytes mismatch/);
  });
});

describe('E. scanPluginFile：只 readFile，不 import', () => {
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'airouter-scan-'));
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('顶层 throw 的文件仍能被扫描（证明没有执行）', async () => {
    const p = join(dir, 'boom.mjs');
    await writeFile(
      p,
      `throw new Error('若你看到这句，说明扫描器执行了插件');\nexport const BoomAuthPlugin = () => ({});\n`,
      'utf8',
    );
    const f = await scanPluginFile(p);
    expect(f.providers).toEqual(['boom']);
    /* 哈希必须按磁盘真实字节算 —— 加载器也是这么算的 */
    const onDisk = await readFile(p);
    expect(f.sha256).toBe(createHash('sha256').update(onDisk).digest('hex'));
  });

  it('空文件也能扫（bytes=0、无 provider），而不是抛错', async () => {
    const p = join(dir, 'empty.mjs');
    await writeFile(p, '', 'utf8');
    const f = await scanPluginFile(p);
    expect(f.bytes).toBe(0);
    expect(f.providers).toEqual([]);
    /* 空文件不是"合法但空"，必须能被上层判成"阻断" */
    expect(f.warnings.join()).toContain('provider');
  });
});

describe('F. 警告文案指向真因', () => {
  it('扫不到域名时给出提示（可能运行时拼接）', () => {
    const f = scanPluginSource(`export const NoHostAuthPlugin = () => ({});`);
    expect(f.hosts).toEqual([]);
    expect(f.warnings.join()).toContain('出站域名');
  });

  it('CDN 被排除时说明原因，避免使用者误以为要连它', () => {
    const f = scanPluginSource(`
      export const CdnAuthPlugin = () => ({});
      fetch('https://unpkg.com/x.js');
    `);
    expect(f.hosts).toEqual([]);
    expect(f.cdnHosts).toEqual(['unpkg.com']);
    expect(f.warnings.join()).toContain('CDN');
  });

  it('无 provider 的警告必须指向"加载会失败"，而不是含糊的"建议补充"', () => {
    const f = scanPluginSource(`export const helper = () => ({});`);
    expect(f.providers).toEqual([]);
    /* 文案要能让人知道后果：清单不合法 → 加载直接失败 */
    expect(f.warnings.join()).toContain('加载');
  });
});

/**
 * D-40 · 驼峰歧义：`MiniMaxCode` 该切成 `minimax-code` 还是 `mini-max-code`？
 *
 * 连字符位置无法从驼峰还原 —— 这是信息丢失，不是 bug。但名字**写在源码里**，
 * 所以可以从字面量消歧。这一点必须钉住，因为错判的代价不是"名字难看"：
 * 加载器的宽松匹配照样命中导出名 → 插件加载"成功"，
 * 而 `methodsOf` 比对 `auth.provider === provider` 失败 → 登录方式恒空。
 * 界面说"这个 provider 不支持登录"，真实原因是两个 id 不是同一个词。
 */
describe('E. provider 消歧：驼峰切分有歧义时以源码字面量为准', () => {
  it('minimax 的真实形状：两个导出各自反推成插件自己注册的 id', () => {
    const SRC = `
      const SITES = {
        "minimax-code": { id: "minimax-code", name: "MiniMax Code" },
        "minimax-code-global": { id: "minimax-code-global", name: "MiniMax Code (Global)" },
      }
      export const MiniMaxCodeAuthPlugin = makePlugin(SITES["minimax-code"])
      export const MiniMaxCodeGlobalAuthPlugin = makePlugin(SITES["minimax-code-global"])
    `;
    const f = scanPluginSource(SRC);
    /* 朴素切分会得到 mini-max-code / mini-max-code-global —— 两个都登不上 */
    expect(providerIdFromExportName('MiniMaxCodeAuthPlugin')).toBe('mini-max-code');
    expect(f.providers).toEqual(['minimax-code', 'minimax-code-global']);
  });

  it('字面量里没有同形候选时保留朴素结果，不凭空造名字', () => {
    const f = scanPluginSource(`
      export const AutoclawCnAuthPlugin = () => ({});
      const url = 'https://autoclaw.example.com';
    `);
    expect(f.providers).toEqual(['autoclaw-cn']);
  });

  it('多个同形候选时取朴素值（不猜），并在 warnings 里点出歧义', () => {
    const f = scanPluginSource(`
      const a = "mini-max-code";
      const b = "minimax-code";
      export const MiniMaxCodeAuthPlugin = () => ({});
    `);
    expect(f.providers).toEqual(['mini-max-code']);
    expect(f.warnings.join(' ')).toContain('歧义');
    expect(f.warnings.join(' ')).toContain('minimax-code');
  });

  it('大写开头的字符串不算 provider 候选（类型名/消息不该被误收）', () => {
    const lits = collectProviderLiterals(`
      const t = "MiniMaxCode"; const u = "UPPER"; const ok = "minimax-code";
    `);
    expect(lits).toEqual(['minimax-code']);
  });

  it('resolveProviderId 对非 AuthPlugin 导出返回 null（不把辅助函数当 provider）', () => {
    expect(resolveProviderId('makePlugin', [])).toBeNull();
    expect(resolveProviderId('AuthPlugin', [])).toBeNull();
    expect(resolveProviderId('_internal', [])).toBeNull();
  });
});
