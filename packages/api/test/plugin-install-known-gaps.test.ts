/**
 * **GAP-01 ~ GAP-07 的回归**（原为 `it.fails` 钉桩，缺陷修好后转为正常 `it`）。
 *
 * ── 这些用例的来历值得记下来，因为它们全都不是"接口报错"型缺陷 ──
 * 每一格的共同特征是**接口返回 200、页面显示一句人话，而那句话是错的**：
 * 文件被删了却说"已安装"、授权被撤了却说"已启用"、刚允许的动作下一步 404。
 * 这类缺陷不会被任何"响应码对不对"的断言抓到，只能靠把**事实**回表核对
 * （磁盘有没有、库行是什么、账户能不能被选路）。
 *
 * 最初用 `it.fails` 是因为它们当时确实不成立；按"修好后必须回来更新记录"
 * 的约定，现在全部转为正常断言 —— 它们从此是回归防线，而不是待办清单。
 *
 * 每条都保留：怎么触发的、危害是什么、正确行为是什么。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  listAccountKeys,
  listPluginRegistry,
  upsertPluginRegistry,
  type Database,
} from '@airouter/storage';
import { createPluginFixture, ADMIN, DEMO_PLUGIN_ID, type PluginFixture } from './plugin-fixture';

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

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const sha = (text: string): string =>
  createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

function source(provider = 'Newdemo', host = 'newdemo.example.com'): string {
  return `
export const ${provider}AuthPlugin = async () => ({});
void 'https://${host}/v1';
`;
}

async function appWith(over: Record<string, unknown> = {}) {
  const runtimePlugins = createRuntimePluginRegistry();
  const loginSessions = new LoginSessionManager();
  const app = await buildApp({
    logger: false,
    database: F.db as Database,
    pluginDir: F.root(),
    runtimePlugins,
    loginSessions,
    ...over,
  });
  return { app, runtimePlugins, loginSessions };
}

async function enable(app: Awaited<ReturnType<typeof buildApp>>, id = DEMO_PLUGIN_ID) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/admin/plugins/${id}/enable`,
    headers: ADMIN,
    payload: { acknowledgedPaths: [], acknowledgedCode: true },
  });
}

describe('GAP-01 · 卸载后仍可"启用" → 幽灵授权（UI 可直接触发）', () => {
  /**
   * ── 完整触发链（全在界面上，不需要 curl）──
   * 1. 插件处于「已停止 · 代码驻留」或「可用」
   * 2. 点「卸载」→ 目录删除、账户停用、凭据清空、registry 行删除
   * 3. 卡片状态变成 `installed_disabled`（因为 authorized=false），
   *    `plugin-status.ts` 给它的 `primaryAction` 是 `enable` → **界面渲染「启用」按钮**
   * 4. 点「启用」→ **200 成功**：建出 active 账户 + active Key + baseUrl，
   *    并 upsert `plugin_registry.enabled=true`
   * 5. 但目录已不存在，代码永远不会加载 → 卡片显示「已启用 · 待重启」，`present=false`
   *
   * ── 危害 ──
   * ① 一次点击就让"卸载会删掉库行"这条保证失效，且界面不会提示任何异常；
   * ② 留下一个 status=active、有 active Key、有 baseUrl 的账户 ——
   *    它会被候选展开选中，然后投递时报 `plugin_not_loaded`，
   *    使用者看到的是一次**没有原因的上游失败**；
   * ③ 重启后该插件**不在列表里**（磁盘无目录 → 注册表无 entry），
   *    于是那条 `enabled=true` 的行与那个账户**在界面上无法清理**。
   *
   * ── 正确行为 ──
   * `enable` 必须拒绝"磁盘上没有目录"的插件：目录不存在意味着不存在可授权的代码，
   * 授权一个空身份没有语义。或者卡片在 `present=false` 时不给 `enable` 主操作。
   */
  it('卸载后 enable 被拒绝（目录不存在 → 无代码可授权）', async () => {
    const { app, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]),
    });
    try {
      await enable(app);
      const del = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      expect(del.statusCode).toBe(200);
      expect(existsSync(join(F.root(), 'runtime', DEMO_PLUGIN_ID))).toBe(false);

      const res = await enable(app);
      expect(res.statusCode, '目录已删，不该还能启用').toBe(400);
      expect(res.json().error.details.reason).toBe('install_missing_on_disk');
      /* 文案必须指向"目录不存在"这个真因，而不是含糊的"插件不存在" */
      expect(res.json().error.message).toContain('manifest.json');
      expect(res.json().error.message).toContain('重新安装');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载后即使误点启用，也不会留下 active 账户 / enabled=true 的库行', async () => {
    const { app, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]),
    });
    try {
      await enable(app);
      await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      await enable(app);

      /* 现状：账户被重新激活到 active，且有 active Key 与 baseUrl */
      const acc = (await listSuppliers(F.db)).find(
        (s) => s.providerType === `plugin:${DEMO_PLUGIN_ID}`,
      );
      const keys = acc ? await listAccountKeys(F.db, acc.accountPk) : [];
      const selectable =
        acc?.status === 'active' && Boolean(acc.openaiBaseUrl) && keys.some((k) => k.status === 'active');

      expect(selectable, '账户变成"可被选路"，但对应插件代码不存在').toBe(false);
      /* 现状：库行 enabled=true */
      expect((await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID))
        .toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-02 · 卸载后卡片仍显示「已安装」（computePluginState 不读 present）', () => {
  /**
   * `RuntimeStateInput` 里有 `present` 字段，`buildPluginListView` 也传了它 ——
   * 但 `computePluginState` 的**函数体一次都没读它**（可 grep 验证）。
   * 于是"磁盘上没有"这个维度对 `state` 完全没有影响。
   *
   * 表现：卸载一个**未加载**的插件后（codeResident=false，因为代码本来就没进内存），
   * `authorized=false` + `codeLoaded=false` → 落到 `installed_disabled`，
   * 而 `plugin-status.ts` 把它映射成「**已安装** · 未启用」，主操作是「启用」。
   * 文件已经被删了，界面却说"已安装"。
   *
   * 这条同时是 GAP-01 的**上游成因**：正是这个标签给了「启用」按钮。
   */
  it('磁盘上没有目录时，state 是 missing_on_disk（不是"已安装"）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>).find(
        (p) => p.id === DEMO_PLUGIN_ID,
      )!;
      /* 事实：present=false → 必须是一个不暗示"已安装"、也不给「启用」的状态 */
      expect(rt.present).toBe(false);
      expect(rt.state, 'present=false 却说"已安装"，且给了「启用」主操作')
        .toBe('missing_on_disk');
      /* 主操作必须消失 —— 否则又出现一个点了就写幽灵授权的按钮 */
      expect(rt.authorized).toBe(false);
      expect(rt.codeLoaded).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-03 · 安装成功后新插件在列表里看不见（REQ-09 验收标准未达成）', () => {
  /**
   * REQ-09 的验收标准原文：「列表该插件显示 `已安装 · 未启用`，主按钮为「启用」」。
   *
   * 实测：commit 之后 `GET /plugins` **完全不返回**这个新 id。
   * 原因：列表的运行时条目来自 `runtimeRegistry.all()`，而注册表只在启动时
   * 从磁盘扫一遍；安装写的是磁盘，没动注册表。于是：
   *   · 界面"回到列表"看不到任何新东西；
   *   · `POST /plugins/<新id>/enable` 返回 **404 plugin not found** ——
   *     而 commit 响应刚刚告诉前端 `nextAction: 'enable'`。
   *
   * 值得说明的是：**"必须先重启"这个结论本身是对的**（代码只能启动时 import），
   * 所以这不是"谎报已生效"。但 REQ-09 的验收标准描述的是"装完就能在列表里
   * 看到并点启用"，与实现不符；而 commit 响应里的 `nextAction: 'enable'`
   * 会让前端给出一个点了就 404 的按钮。
   */
  it('安装后列表能看到新插件（state=installed_disabled）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const src = source();
      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'fresh.mjs', contentBase64: b64(src), id: 'fresh', sha256: sha(src) },
      });
      expect(ins.statusCode).toBe(200);

      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const found = (list.json().data as Array<Record<string, unknown>>).find(
        (p) => p.id === 'fresh',
      );
      expect(found, '安装后列表里没有新插件（REQ-09 要求显示"已安装 · 未启用"）')
        .toBeTruthy();
      expect(found!.state).toBe('installed_disabled');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('commit 响应说 nextAction=enable，那 enable 就真的能用（不再是 404）', async () => {
    const { app, loginSessions } = await appWith({ enabledRuntimePlugins: new Set<string>() });
    try {
      const src = source();
      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'fresh2.mjs', contentBase64: b64(src), id: 'fresh2', sha256: sha(src) },
      });
      expect(ins.json().nextAction).toBe('enable');

      const en = await enable(app, 'fresh2');
      expect(en.statusCode, 'nextAction 说 enable，实际却 404').toBe(200);
      /**
       * D-38：启用写完授权就地把这份代码加载进进程，所以登录面板不再是
       * "必然 404" 的死路 —— 这正是本 GAP 当初最刺眼的后果。
       */
      expect(en.json().acknowledged).toBe(true);
      expect(en.json().enabled).toBe(true);
      expect(en.json().hotLoad).toBe('loaded');
      expect(en.json().requiresRestart).toBeUndefined();
      /**
       * D-43：启用不建账号，所以此刻零账号 → 指向「新增账号」。
       * 本用例守的是"enable 不再是 404"（GAP-03 的后果），那一条已由
       * `statusCode === 200` 与 `hotLoad === 'loaded'` 证明。
       */
      expect(en.json().nextAction).toBe('create_account');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-04 · 覆盖修好坏的插件后，卡片仍报「加载失败」+「清单被外部修改过」', () => {
  /**
   * 场景：插件在启动时因哈希不符 `load_failed`；使用者通过界面覆盖安装了
   * **正确**的新内容（正好是 REQ-22 "允许以覆盖方式修复"）。
   *
   * 现状：
   *   · `state` 仍是 `load_failed`，`loadError` 仍是启动时那句
   *     `sha256_mismatch: pinned <旧> … but file is <旧篡改值>`；
   *   · `manifestModified` 变成 **true**（误报）。
   *
   * 后者的成因值得记下来：`buildPluginListView` 里
   *   `const onDisk = rt.manifest.runtime.sha256` —— 变量名叫 `onDisk`，
   *   但 `rt.manifest` 是**启动时**读进内存的那份，不是磁盘现状。
   *   覆盖安装把 DB 指纹更新成了新内容的哈希，于是"DB(新) vs 内存(旧)"
   *   必然不等，被当成"磁盘上的插件被外部修改过"。
   *   实际上磁盘**刚被界面自己写过**，没有任何外部改动。
   *
   * 危害：使用者照着"去修代码/哈希"的引导去做，而该做的是重启。
   */
  it('覆盖修复后不报 manifestModified（磁盘没被外部改动）', async () => {
    const dir = join(F.root(), 'runtime', DEMO_PLUGIN_ID);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'index.mjs'), '// tampered\n', 'utf8');
    await upsertPluginRegistry(F.db, {
      pluginId: DEMO_PLUGIN_ID,
      version: '1.0.0',
      permissions: {
        readablePaths: [],
        allowedOutboundHosts: ['demo.example.com'],
        mayDecryptSecrets: false,
        mayReadSystemCredentials: false,
      },
      enabled: true,
      fingerprint: '0000000000000000',
      enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const good = source('Demo', 'demo.example.com');
      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: `${DEMO_PLUGIN_ID}.mjs`,
          contentBase64: b64(good),
          id: DEMO_PLUGIN_ID,
          sha256: sha(good),
          overwrite: true,
        },
      });
      expect(ins.statusCode).toBe(200);

      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>).find(
        (p) => p.id === DEMO_PLUGIN_ID,
      )!;
      expect(rt.manifestModified, '磁盘刚被界面自己重写过，不是"外部修改"').toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-05 · base64 尾随空白：能否通过取决于源文件长度（协议不自洽）', () => {
  /**
   * `BASE64_RE = /^[A-Za-z0-9+/\r\n\t ]+={0,2}$/` 要求 `=` 紧贴串尾。
   * 于是：
   *   · 源文件长度 %3 == 0（无 padding）→ 内部换行、尾随 `\r\n`、尾随空格**全部接受**
   *   · 源文件长度 %3 != 0（有 padding）→ 同样的尾随空白**全部拒绝**
   *
   * 同一份协议，接受与否取决于源文件字节数。浏览器路径
   * （`FileReader.readAsDataURL`，不换行不尾随）不会撞上，
   * 但 MIME 风格（76 列 CRLF）的外部脚本会，且 message 说的是
   * 「不是合法的 base64 —— 请用 JSON 传原始文件字节的 base64，不要传文件路径或文本内容」
   * —— 使用者传的正是 base64，这句话会把他引到完全错误的方向。
   *
   * 正确行为：先剥除尾随空白（`\r\n\t ` 已在字符集里），再校验 `=` 的位置；
   * 或者直接 `trim()` 后再匹配。
   */
  it('带 padding 的 base64 + 尾随 CRLF 被接受（与无 padding 时一致）', async () => {
    /* 找一个"带 padding"的源码 */
    let src = '';
    for (let n = 0; n < 400; n += 1) {
      const candidate = `export const PadAuthPlugin = () => ({});\nvoid 'https://pad.example.com';\n//${'a'.repeat(n)}`;
      if (b64(candidate).endsWith('=')) {
        src = candidate;
        break;
      }
    }
    expect(src).not.toBe('');
    const std = b64(src);
    expect(std.endsWith('=')).toBe(true);

    const { app, loginSessions } = await appWith();
    try {
      /* 无 padding 时尾随 CRLF 是被接受的 —— 同一形态在这里应得到同样结果 */
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'pad.mjs', contentBase64: `${std}\r\n` },
      });
      expect(res.statusCode, '带 padding + 尾随 CRLF 被拒；无 padding 时却接受').toBe(200);
      expect(res.json().sha256).toBe(sha(src));
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-06 · 0 字节文件的 message 指向"缺字段"而不是"文件是空的"', () => {
  /**
   * 使用者选了一个 0 字节文件 → 前端传 `contentBase64: ''`。
   * 但 `''` 与"根本没传这个字段"在解码前无法区分，于是走进第一个分支，
   * message 说「缺少 `filename` 或 `contentBase64` —— 上传体必须是 JSON…」。
   *
   * reason 是 `install_empty`（两者共用），所以调用方分支不受影响；
   * 但**文案指错了真因**：使用者确实选了文件，只是文件是空的。
   * 而 `decodeUpload` 里"0 字节"那一段的文案（"解码后是 0 字节"）反而永远
   * 走不到 —— 只有传纯空白串才能到那里。
   */
  it('0 字节文件提示"0 字节"而不是"缺少字段"', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        /* filename 有值，只有内容是空的 —— 这是一个"选了空文件"的请求 */
        payload: { filename: 'empty.mjs', contentBase64: '' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_empty');
      expect(res.json().error.message).toContain('0 字节');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-07 · 手工填的 provider 完全不做字符校验（可写入任意串）', () => {
  /**
   * `normalizeProviders` 只做 trim + 去重，长度与字符集都不校验。
   * 实测可写入：`'a b'`、`'../evil'`、200 个 `A`、中文。
   *
   * ── 危害分级：低（不是执行风险）──
   * provider 会被写进清单 `runtime.providers`，随后：
   *   · `setAccountPluginProvider` 把它写进 `accounts.plugin_provider`；
   *   · 数据面用它 `findByProvider(provider)` 反查 —— 查不到只会报
   *     `plugin_not_loaded`，不会拼进路径或 SQL（drizzle 参数化）。
   * 所以这不是注入。但一个含空格/斜杠的 provider 会让插件**永远加载不出
   * 对应导出**，而加载器只报"这个 provider 没有对应导出"，
   * 与"你手工填错了"之间的因果链很长。
   *
   * 正确行为：`providers` 应复用与 `PLUGIN_ID_RE` 同款的字符集约束，
   * 并在预览页就给出可读的拒绝原因（而不是落盘后加载时才失败）。
   */
  it('含空格/斜杠/超长的 provider 被拒绝，且不落盘', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'q.mjs',
          contentBase64: b64(src),
          id: 'q-prov',
          sha256: sha(src),
          providers: ['a b', '../evil', 'A'.repeat(200)],
        },
      });
      expect(res.statusCode, '任意串都被当成合法 provider 写进清单').toBe(400);
      expect(res.json().error.details.reason).toBe('install_bad_provider');
      /* 三个非法值都要在 details 里点出来，否则使用者得逐个试 */
      expect(res.json().error.details.invalid).toEqual(
        expect.arrayContaining(['a b', '../evil', 'A'.repeat(200)]),
      );
      /* 关键：什么都没落盘 */
      expect(existsSync(join(F.root(), 'runtime', 'q-prov'))).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-08 · 加载失败的汇总提示（QA 指出的真实盲区）', () => {
  /**
   * `restartPending` 不含 `load_failed` 这个取舍是对的（两者该做的动作相反），
   * 但代价是一个真实盲区：构造出过 `restartPending=0` 而某张卡片是红色
   * `load_failed` 的页面 —— 此时**顶部一片安静**，只有逐张卡片扫一遍
   * 才能发现异常。而"顶部有没有汇总"正是使用者判断"要不要往下看"的依据。
   *
   * 所以补一个**独立**的 `meta.loadFailed`。它必须与 `restartPending` 分开：
   * 合并会让横幅说"重启就能好"，而重启修不好坏掉的代码。
   */
  it('有加载失败的插件时，meta.loadFailed 计数 > 0 而 restartPending 仍为 0', async () => {
    /* 造一个哈希不符：改文件不动清单 */
    const dir = join(F.root(), 'runtime', DEMO_PLUGIN_ID);
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'index.mjs'), '// tampered\n', 'utf8');
    await upsertPluginRegistry(F.db, {
      pluginId: DEMO_PLUGIN_ID,
      version: '1.0.0',
      permissions: {
        readablePaths: [],
        allowedOutboundHosts: ['demo.example.com'],
        mayDecryptSecrets: false,
        mayReadSystemCredentials: false,
      },
      enabled: true,
      fingerprint: '0000000000000000',
      enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const meta = res.json().meta as { restartPending: number; loadFailed: number };
      const card = (res.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === DEMO_PLUGIN_ID)!;

      expect(card.state).toBe('load_failed');
      expect(meta.loadFailed).toBe(1);
      /**
       * 关键：`restartPending` **不**包含它。
       * 否则横幅会说"1 个变更待重启"，而重启之后它仍然是红的。
       */
      expect(meta.restartPending).toBe(0);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('一切正常时两个计数都是 0（不制造噪音横幅）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      expect(res.json().meta).toEqual({ restartPending: 0, loadFailed: 0 });
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-09 · missing_on_disk 的清理路径（残留库记录必须能被卸载）', () => {
  /**
   * GAP-02 让这种卡片显示「文件已丢失」，主操作是「重新安装」。
   * 但还有一个收尾动作：**卸载** —— 它要能把残留的库行与账户清掉。
   *
   * 若不支持，用户只剩"重新安装"一条路 —— 而他可能就是想彻底不要它了。
   * 而手工删库对使用者不可行（要连数据库）。
   */
  it('磁盘无目录但库有行时，DELETE 仍能清理干净而不是 404', async () => {
    const { rm } = await import('node:fs/promises');
    await rm(join(F.root(), 'runtime', DEMO_PLUGIN_ID), { recursive: true, force: true });
    await upsertPluginRegistry(F.db, {
      pluginId: DEMO_PLUGIN_ID,
      version: '1.0.0',
      permissions: {
        readablePaths: [],
        allowedOutboundHosts: ['demo.example.com'],
        mayDecryptSecrets: false,
        mayReadSystemCredentials: false,
      },
      enabled: true,
      fingerprint: 'abcdef0123456789',
      enabledAt: new Date(),
    });

    const { app, loginSessions } = await appWith({ runtimePluginEnvIds: [DEMO_PLUGIN_ID] });
    try {
      const res = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}`,
        headers: ADMIN,
      });
      /* 目录本来就没有 → removed=false，但库行必须被清掉 */
      expect(res.statusCode).toBe(200);
      expect((await listPluginRegistry(F.db)).find((r) => r.pluginId === DEMO_PLUGIN_ID))
        .toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('GAP-10 · enable 一个已加载插件不得动它的运行时状态（回归护栏）', () => {
  /**
   * ── 这条守的是一个**修过的真实 bug**，而不是假想风险 ──
   *
   * 修 GAP-03 时我为了让"刚装完的插件也能启用"，在 enable 里从磁盘清单
   * 现补一个 `plugin: null` 的 entry。第一版**无条件** `registry.set(...)`，
   * 于是 enable 一个**正在运行**的插件会把它的 `plugin` 从已加载实例改成 null：
   *   · `codeLoaded` 变 false → 卡片从「运行中」跳成「已启用 · 待重启」
   *   · `GET /plugins/:id/auth` 说 `loaded: false` → 登录面板报"未加载"
   * 而进程里那段代码其实还在跑、还能投递。
   *
   * 一个读-判断动作（"我同意执行"）不该改动运行时状态。修法是 `if (!rtEntry)`
   * 守卫。
   *
   * ── 为什么这条护栏必须单独存在 ──
   * 当初我是靠 5 个**别的**既有用例变红才发现的（它们测的是启用语义、
   * 账户建没建、列表字段，不是"实例引用有没有被换掉"）。
   * 也就是说：去掉 `if (!rtEntry)` 之后，那 5 条会红，但**红的理由**与
   * 这个不变式无关，下一个人可能顺手改断言把它"修绿"。
   * 这里用 `toBe`（同一对象引用）直接钉住不变式本身。
   */
  it('enable 已加载插件后：plugin 实例是同一个引用、loadOutcome 不降级、登录仍可用', async () => {
    const runtimePlugins = createRuntimePluginRegistry();
    const loginSessions = new LoginSessionManager();
    const app = await buildApp({
      logger: false,
      database: F.db as Database,
      pluginDir: F.root(),
      /* 声明已启用 → 启动时就 import，得到"已加载"这个前提 */
      enabledRuntimePlugins: new Set([DEMO_PLUGIN_ID]),
      runtimePlugins,
      loginSessions,
    });
    try {
      /* 前提：确实已加载。否则这条用例证明不了一件事 */
      const before = runtimePlugins.get(DEMO_PLUGIN_ID);
      expect(before?.plugin, '前提不成立：插件没被加载，用例无效').not.toBeNull();
      expect(before?.loadOutcome).toBe('loaded');
      const instanceBefore = before!.plugin;

      const res = await enable(app);
      expect(res.statusCode).toBe(200);

      const after = runtimePlugins.get(DEMO_PLUGIN_ID);
      /**
       * `toBe` 而不是 `toEqual`：`toEqual` 会深比较两个结构相同的对象，
       * 而"实例被换成了一个长得一样的新对象"恰恰是这个 bug 的危害
       * （闭包里握着的旧引用与新引用不是一回事）。
       */
      expect(after?.plugin, 'plugin 实例被换掉或清空了 —— enable 不该动运行时状态')
        .toBe(instanceBefore);
      expect(after?.loadOutcome, 'loadOutcome 不该被降级').toBe('loaded');
      expect(after?.error).toBeNull();

      /* 列表口径必须一致：否则界面会说"待重启"而代码还在跑 */
      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const card = (list.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === DEMO_PLUGIN_ID)!;
      expect(card.codeLoaded).toBe(true);
      expect(card.state).not.toBe('awaiting_restart');

      /* 登录端点仍认这个插件 —— 实例丢了它会 404/报未加载 */
      const auth = await app.inject({
        method: 'GET', url: `/api/v1/admin/plugins/${DEMO_PLUGIN_ID}/auth`, headers: ADMIN,
      });
      expect(auth.statusCode).toBe(200);
      expect(auth.json().loaded).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
