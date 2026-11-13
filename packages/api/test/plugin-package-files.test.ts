/**
 * D-38 多文件插件包回归：从「索引引用」到「真能登录」的整条链路。
 *
 * ── 起因 ──
 * minimax 装完显示"安装成功"，启用后却 `import_failed: Cannot find module
 * ./connector-tools.mjs`。D-36 的在线市场只下载 index.mjs，而真实社区包
 * 把工具函数拆进了兄弟文件。这里要钉住的不是"能传 files 数组"，而是：
 *  ① 每个依赖都钉哈希，改一个字节就拒绝加载；
 *  ② 所有**实际会被 import** 的相对引用（含传递闭包）都必须被钉住；
 *  ③ 装不了的相对引用要报错，不能静默忽略；
 *  ④ 最后必须真的走到 `GET /auth` methods 非空 —— 用户问的是"登不了"。
 *
 * 全程用能真被 import 的最小包，不用 mock：这一组的价值恰恰在跨进程边界。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildRuntimeManifest,
  loadRuntimePlugin,
  scanPluginSource,
  scanRelativeRefs,
  scanUnsupportedRelativeRefs,
} from '@airouter/plugins';
import { ADMIN, createPluginFixture, type PluginFixture } from './plugin-fixture';
import {
  checkDependencyClosure,
  decodePackageFiles,
  MAX_PACKAGE_FILES,
} from '../src/plugin-package';
import { readValidatedManifest, runtimeRootOf } from '../src/plugin-disk';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

const P = '/api/v1/admin';
const ID = 'pkgmulti';

/** 入口引用 ./helper.mjs；helper 又引用 ./data.json（传递闭包两层） */
const ENTRY = `
import { label } from "./helper.mjs";
export const PkgmultiAuthPlugin = async ({ client }) => ({
  auth: {
    provider: 'pkgmulti',
    methods: [{ type: 'oauth', label, async authorize() { return { type: 'success', access: 'x' }; } }],
  },
});
void 'https://pkgmulti.example.com/v1';
`;
const HELPER = `import { readFileSync } from 'node:fs';
const data = JSON.parse(readFileSync(new URL("./data.json", import.meta.url), "utf8"));
export const label = String(data?.label ?? 'fallback');
`;
const DATA = `{ "label": "from-helper" }\n`;

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}
function sha(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}
function fileOf(name: string, text: string, withSha = true) {
  return {
    name,
    contentBase64: b64(text),
    ...(withSha ? { sha256: sha(text) } : {}),
  };
}
function filesOf(...pairs: Array<[string, string]>): Array<ReturnType<typeof fileOf>> {
  return pairs.map(([n, t]) => fileOf(n, t));
}
function entryBody(extra: Record<string, unknown> = {}) {
  return { filename: 'pkgmulti.mjs', contentBase64: b64(ENTRY), ...extra };
}

/** 每个用例都起独立 app；依赖文件走的是真实磁盘，路径随 F.reset 变化 */
async function appWith() {
  const built = await F.appWithPlugin();
  return built;
}

describe('A. 纯函数：相对引用与依赖闭包', () => {
  it('认得 from / 裸 import / 动态 import / new URL 四种写法', () => {
    const src = `
import { a } from "./a.mjs";
import "./b.mjs";
const c = () => import("./c.mjs");
const d = new URL("./d.json", import.meta.url);
export const XAuthPlugin = async () => ({});
`;
    expect(scanRelativeRefs(src)).toEqual(['a.mjs', 'b.mjs', 'c.mjs', 'd.json']);
    expect(scanUnsupportedRelativeRefs(src)).toEqual([]);
  });

  it('父目录 / 子目录 / 非 .mjs|.json 一律不被当成"可装依赖"，而是被点名', () => {
    const src = `
import { a } from "../evil.mjs";
import { b } from "./sub/evil.mjs";
const c = new URL("./image.png", import.meta.url);
`;
    expect(scanRelativeRefs(src)).toEqual([]);
    expect(scanUnsupportedRelativeRefs(src)).toEqual([
      '../evil.mjs', './image.png', './sub/evil.mjs',
    ]);
  });

  it('闭包要穿透两层：helper 引用的 data.json 也算"会被 import"', () => {
    const files = [
      { name: 'helper.mjs', content: HELPER, bytes: 0, sha256: '' },
      { name: 'data.json', content: DATA, bytes: 0, sha256: '' },
    ];
    const c = checkDependencyClosure(ENTRY, files);
    expect(c.required).toEqual(['data.json', 'helper.mjs']);
    expect(c.missing).toEqual([]);
    expect(c.unsupported).toEqual([]);
    expect(c.unreferenced).toEqual([]);
  });

  it('依赖文件里的出站域名也要收进闭包（入口常只是壳）', () => {
    /**
     * ── 真实形状，来自 doubao-work（D-55）──
     *
     * 入口 `index.mjs` 里唯一的 URL 是占位 BASE `doubao-work.invalid`，
     * 而它真正驱动的 `www.doubao.com` 写在 `doubao.mjs` 里。
     *
     * 只扫入口就把清单白名单填成占位域名，后果是**装完一个请求都发不出去**：
     * 出站守卫拦掉所有投递，而报错是"域名不在白名单"——
     * 使用者会去怀疑插件或网络，真因是安装侧漏扫了依赖。
     */
    const files = [
      {
        name: 'doubao.mjs',
        content: 'const HOME = "https://www.doubao.com"; export const x = HOME;',
        bytes: 0,
        sha256: '',
      },
    ];
    const c = checkDependencyClosure('import { x } from "./doubao.mjs"; export const y = x;', files);
    expect(c.required).toEqual(['doubao.mjs']);
    expect(c.hosts).toEqual(['www.doubao.com']);
  });

  it('依赖里的回环 / CDN 域名不进 hosts（与入口同一套过滤）', () => {
    /**
     * 过滤规则必须与入口完全一致，否则依赖里一个 `http://127.0.0.1:8080`
     * （插件起本地 OAuth 回环是正常行为）就会进白名单，
     * 而那等于给插件开了访问本机服务的口子。
     */
    const files = [
      {
        name: 'dep.mjs',
        content: 'const a = "http://127.0.0.1:8080/cb"; const b = "https://unpkg.com/x"; const c = "https://api.example.com";',
        bytes: 0,
        sha256: '',
      },
    ];
    const c = checkDependencyClosure('import "./dep.mjs";', files);
    expect(c.hosts).toEqual(['api.example.com']);
  });

  it('少一个依赖就如实报 missing，而不是装出残包', () => {
    const files = [{ name: 'helper.mjs', content: HELPER, bytes: 0, sha256: '' }];
    const c = checkDependencyClosure(ENTRY, files);
    expect(c.required).toEqual(['data.json', 'helper.mjs']);
    expect(c.missing).toEqual(['data.json']);
  });

  it('依赖自己引用装不了的路径也要拦：入口干净不代表整包干净', () => {
    const files = [{
      name: 'helper.mjs',
      content: `import { x } from "../outside.mjs";\nexport const label = 'x';\n`,
      bytes: 0,
      sha256: '',
    }];
    expect(checkDependencyClosure(`import { label } from "./helper.mjs";`, files).unsupported)
      .toEqual(['../outside.mjs']);
  });

  it('decodePackageFiles 拒绝保留名（覆盖入口或清单就是自授权）', () => {
    for (const name of ['index.mjs', 'manifest.json', 'INDEX.MJS']) {
      const r = decodePackageFiles([fileOf(name, 'x')], 10);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issue.reason).toBe('install_reserved_dependency');
    }
  });

  it('decodePackageFiles 拒绝路径穿越、重复名、坏 base64 与超限数量', () => {
    const bad = [
      [fileOf('../evil.mjs', 'x'), 'install_bad_dependency_name'],
      [fileOf('sub/evil.mjs', 'x'), 'install_bad_dependency_name'],
      [fileOf('a.txt', 'x'), 'install_bad_dependency_name'],
      [{ name: 'good.mjs', contentBase64: '!!!!' }, 'install_bad_dependency_base64'],
    ] as const;
    for (const [item, reason] of bad) {
      const r = decodePackageFiles([item], 10);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.issue.reason).toBe(reason);
    }
    const dup = decodePackageFiles([fileOf('a.mjs', 'x'), fileOf('A.MJS', 'y')], 10);
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.issue.reason).toBe('install_duplicate_dependency');

    const many = decodePackageFiles(
      Array.from({ length: MAX_PACKAGE_FILES + 1 }, (_, i) => fileOf(`f${i}.mjs`, 'x')),
      10,
    );
    expect(many.ok).toBe(false);
    if (!many.ok) expect(many.issue.reason).toBe('install_too_many_files');
  });

  it('commit 阶段必须回传预检哈希，且服务端以实测值为准', () => {
    const good = decodePackageFiles([fileOf('helper.mjs', 'x')], 10, { requireDeclaredSha256: true });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.files[0]?.sha256).toBe(sha('x'));

    const missing = decodePackageFiles(
      [{ name: 'helper.mjs', contentBase64: b64('x') }], 10,
      { requireDeclaredSha256: true },
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.issue.reason).toBe('install_dependency_hash_missing');

    const changed = decodePackageFiles(
      [{ name: 'helper.mjs', contentBase64: b64('x'), sha256: sha('y') }], 10,
      { requireDeclaredSha256: true },
    );
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.issue.reason).toBe('install_dependency_content_changed');
  });
});

describe('B. HTTP：preview / commit 的多文件协议', () => {
  it('preview 返回逐文件哈希，且**带 files 也不落盘**', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const before = (await stat(join(F.root(), 'runtime'))).mtimeMs;
      const r = await app.inject({
        method: 'POST', url: `${P}/plugins/install/preview`, headers: ADMIN,
        payload: entryBody({ files: filesOf(['helper.mjs', HELPER], ['data.json', DATA]) }),
      });
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.canCommit).toBe(true);
      expect(b.files.map((f: { name: string }) => f.name)).toEqual(['data.json', 'helper.mjs']);
      expect(b.files[0]?.sha256).toBe(sha(DATA));
      expect(b.dependencyFiles).toEqual(['data.json', 'helper.mjs']);
      expect(b.missingDependencies).toEqual([]);
      expect((await stat(join(F.root(), 'runtime'))).mtimeMs).toBe(before);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('落盘清单的白名单必须包含**依赖里**的域名，不只是入口的（D-55）', async () => {
    /**
     * ── 这条钉的是一个极易漏的三处不一致 ──
     *
     * fetch / preview / commit 的**响应体**都改成用合并后的 hosts 了，
     * 界面上看起来完全正确（白名单里有 doubao.com）。但落盘的清单
     * 是由 `buildRuntimeManifest({ facts })` 生成的，而那里我最初只覆盖了
     * `providers`、漏了 `hosts` —— 于是：
     *
     *   界面：白名单包含 www.doubao.com ✓
     *   清单：只有 doubao-work.invalid ✗
     *   结果：装好了、启用了、请求全被出站守卫拦掉
     *
     * 这类"响应体对了、持久化没对"的缺陷看不出来，只能断言磁盘上的文件。
     */
    const depWithHost = `export const home = "https://dep-only.example.com/api";\n`;
    const { app, loginSessions } = await appWith();
    try {
      const entry = `
import { home } from "./dep.mjs";
export const HostmultiAuthPlugin = async () => ({
  auth: { provider: 'hostmulti', methods: [{ type: 'oauth', label: home }] },
});
void 'https://entry-only.example.com/v1';
`;
      const body = {
        filename: 'index.mjs',
        contentBase64: b64(entry),
        id: 'hostmulti',
        sha256: sha(entry),
        version: '1.0.0',
        files: filesOf(['dep.mjs', depWithHost]),
      };

      const pv = await app.inject({
        method: 'POST', url: `${P}/plugins/install/preview`, headers: ADMIN, payload: body,
      });
      expect(pv.statusCode).toBe(200);
      expect(pv.json().hosts.sort()).toEqual(['dep-only.example.com', 'entry-only.example.com']);

      const c = await app.inject({
        method: 'POST', url: `${P}/plugins/install`, headers: ADMIN, payload: body,
      });
      expect(c.statusCode).toBe(200);

      /** 真正的判据：磁盘上的清单，而不是响应体 */
      const m = JSON.parse(await readFile(join(F.root(), 'runtime/hostmulti/manifest.json'), 'utf8'));
      expect([...m.permissions.allowedOutboundHosts].sort())
        .toEqual(['dep-only.example.com', 'entry-only.example.com']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('缺依赖：preview 标 canCommit=false，commit 400 且不留半装目录', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const pv = await app.inject({
        method: 'POST', url: `${P}/plugins/install/preview`, headers: ADMIN,
        payload: entryBody({ files: filesOf(['helper.mjs', HELPER]) }),
      });
      expect(pv.json().canCommit).toBe(false);
      expect(pv.json().blockReasons).toContain('install_missing_dependency');
      expect(pv.json().missingDependencies).toEqual(['data.json']);

      const commit = await app.inject({
        method: 'POST', url: `${P}/plugins/install`, headers: ADMIN,
        payload: {
          ...entryBody({ files: filesOf(['helper.mjs', HELPER]) }),
          id: ID, sha256: sha(ENTRY),
        },
      });
      expect(commit.statusCode).toBe(400);
      expect(commit.json().error.details.reason).toBe('install_missing_dependency');
      await expect(stat(join(runtimeRootOf(F.root()), ID))).rejects.toThrow();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('依赖哈希不符 / 保留名 / 装不了的相对引用：一律 400 且不落盘', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const cases: Array<{ files: ReturnType<typeof fileOf>[]; reason: string; entry?: string }> = [
        {
          files: [
            { name: 'helper.mjs', contentBase64: b64(HELPER), sha256: sha('tampered') },
            fileOf('data.json', DATA),
          ],
          reason: 'install_dependency_content_changed',
        },
        { files: [fileOf('index.mjs', 'x'), fileOf('data.json', DATA)], reason: 'install_reserved_dependency' },
        { files: [fileOf('../evil.mjs', 'x')], reason: 'install_bad_dependency_name' },
        {
          entry: `import { x } from "../outside.mjs"; export const PkgmultiAuthPlugin = async () => ({});`,
          files: [], reason: 'install_unsupported_dependency',
        },
      ];
      for (const c of cases) {
        const entry = c.entry ?? ENTRY;
        const r = await app.inject({
          method: 'POST', url: `${P}/plugins/install`, headers: ADMIN,
          payload: {
            filename: 'pkgmulti.mjs', contentBase64: b64(entry),
            files: c.files, id: ID, sha256: sha(entry),
          },
        });
        expect(r.statusCode).toBe(400);
        expect(r.json().error.details.reason).toBe(c.reason);
      }
      await expect(stat(join(runtimeRootOf(F.root()), ID))).rejects.toThrow();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('commit 把入口 + 依赖 + 清单一次落盘，清单 runtime.files 每个都钉了实测哈希', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const files = filesOf(['helper.mjs', HELPER], ['data.json', DATA]);
      const r = await app.inject({
        method: 'POST', url: `${P}/plugins/install`, headers: ADMIN,
        payload: { ...entryBody({ files }), id: ID, sha256: sha(ENTRY) },
      });
      expect(r.statusCode).toBe(200);
      expect(r.json().files.map((f: { name: string }) => f.name))
        .toEqual(['data.json', 'helper.mjs']);

      const dir = join(runtimeRootOf(F.root()), ID);
      expect(await readFile(join(dir, 'index.mjs'), 'utf8')).toBe(ENTRY);
      expect(await readFile(join(dir, 'helper.mjs'), 'utf8')).toBe(HELPER);
      expect(await readFile(join(dir, 'data.json'), 'utf8')).toBe(DATA);
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      expect(manifest.runtime.files).toEqual([
        { name: 'data.json', sha256: sha(DATA) },
        { name: 'helper.mjs', sha256: sha(HELPER) },
      ]);
      expect(manifest.runtime.sha256).toBe(sha(ENTRY));
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('端到端：装 → 启用就地加载 → GET /auth 拿到来自依赖文件的登录方式（minimax 场景）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const files = filesOf(['helper.mjs', HELPER], ['data.json', DATA]);
      const installed = await app.inject({
        method: 'POST', url: `${P}/plugins/install`, headers: ADMIN,
        payload: { ...entryBody({ files }), id: ID, sha256: sha(ENTRY) },
      });
      expect(installed.statusCode).toBe(200);

      const enabled = await app.inject({
        method: 'POST', url: `${P}/plugins/${ID}/enable`, headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json().enabled).toBe(true);
      expect(enabled.json().hotLoad).toBe('loaded');
      expect(enabled.json().requiresRestart).toBeUndefined();

      const auth = await app.inject({
        method: 'GET', url: `${P}/plugins/${ID}/auth`, headers: ADMIN,
      });
      expect(auth.statusCode).toBe(200);
      expect(auth.json().loaded).toBe(true);
      const methods = JSON.stringify(auth.json());
      expect(methods).toContain('from-helper');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 运行时闸门：依赖必须真被钉住', () => {
  const host = { auth: { set: async () => {} } };

  async function installPackage(dir: string, extra: Record<string, unknown> = {}) {
    const facts = scanPluginSource(ENTRY);
    const manifest = buildRuntimeManifest({
      id: ID, version: '1.0.0', facts,
      files: [
        { name: 'data.json', sha256: sha(DATA) },
        { name: 'helper.mjs', sha256: sha(HELPER) },
      ],
    });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.mjs'), ENTRY, 'utf8');
    await writeFile(join(dir, 'helper.mjs'), HELPER, 'utf8');
    await writeFile(join(dir, 'data.json'), DATA, 'utf8');
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, ...extra }), 'utf8');
    return manifest;
  }

  it('依赖被改一个字节 → dependency_sha256_mismatch，拒绝 import', async () => {
    const dir = join(runtimeRootOf(F.root()), 'tamperdep');
    const manifest = await installPackage(dir);
    await writeFile(join(dir, 'helper.mjs'), `${HELPER}\n// tampered\n`, 'utf8');
    const r = await loadRuntimePlugin({ dir, manifest, host, acknowledgedCode: true });    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('dependency_sha256_mismatch');
  });

  it('清单 files=[] 但入口 import 兄弟文件 → dependency_not_pinned（不绕过闸门②）', async () => {
    const dir = join(runtimeRootOf(F.root()), 'unpinneddep');
    const facts = scanPluginSource(ENTRY);
    const manifest = buildRuntimeManifest({ id: 'unpinneddep', version: '1.0.0', facts });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'index.mjs'), ENTRY, 'utf8');
    await writeFile(join(dir, 'helper.mjs'), HELPER, 'utf8');
    await writeFile(join(dir, 'data.json'), DATA, 'utf8');
    const r = await loadRuntimePlugin({ dir, manifest, host, acknowledgedCode: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('dependency_not_pinned');
  });

  it('钉了却缺文件 → dependency_not_found，不是含糊的 import_failed', async () => {
    const dir = join(runtimeRootOf(F.root()), 'missingdep');
    const manifest = await installPackage(dir);
    await rm(join(dir, 'data.json'));
    const r = await loadRuntimePlugin({ dir, manifest, host, acknowledgedCode: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('dependency_not_found');
  });

  it('装好的完整包能加载，且 methods 上的 label 确实来自 helper', async () => {
    const dir = join(runtimeRootOf(F.root()), 'gooddep');
    const manifest = await installPackage(dir);
    const r = await loadRuntimePlugin({ dir, manifest, host, acknowledgedCode: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      const inst = r.plugin.perProvider.get('pkgmulti');
      expect(inst?.auth?.methods?.[0]?.label).toBe('from-helper');
    }
    const checked = await readValidatedManifest(runtimeRootOf(F.root()), 'gooddep');
    expect(checked.ok).toBe(true);
  });
});
