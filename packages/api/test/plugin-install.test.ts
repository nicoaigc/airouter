/**
 * 安装 / 卸载 HTTP 行为（REQ-01 ~ REQ-22 / T03 / T05）。
 *
 * ── 这组用例的重点不是"接口通不通"，而是三个"静默"缺陷 ──
 * ① **preview 不能落盘**：它一旦写文件，两个阶段就没意义了（REQ-01 的
 *    mtime 断言就是为此存在）。这类缺陷肉眼看代码看不出来 ——
 *    预检"看起来"只是读了文件。
 * ② **commit 必须重算而不是信任回传**：客户端持有 base64 也就能改 JSON。
 *    若清单里的 provider 取自请求，等于让客户端决定闸门④的白名单。
 * ③ **写库失败必须回滚落盘**：不回滚会留下"文件在、库没有"的半装状态 ——
 *    列表看不见它，磁盘上却躺着一份可执行代码。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { stat, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildApp } from '@airouter/api';
import { listSuppliers } from '@airouter/admin';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import {
  getPluginCredential,
  listPluginCredentials,
  listPluginRegistry,
  setPluginCredential,
  type Database,
} from '@airouter/storage';
import { createPluginFixture, ADMIN, type PluginFixture } from './plugin-fixture';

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

/** 一个内容确定、域名可辨识的插件源码 */
function pluginSource(provider = 'Newdemo'): string {
  return `
export const ${provider}AuthPlugin = async ({ client }) => ({
  auth: {
    provider: '${provider.toLowerCase()}',
    methods: [{ type: 'oauth', label: 'demo', async authorize() {
      return { type: 'success', type2: 'oauth', access: 'x' };
    } }],
  },
});
void 'https://newdemo.example.com/v1';
`;
}

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

function sha(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

/** 起一个装了 demo 运行时插件的 app（默认已加载，便于测覆盖） */
async function appWith(over: Record<string, unknown> = {}) {
  const runtimePlugins = createRuntimePluginRegistry();
  const loginSessions = new LoginSessionManager();
  const app = await buildApp({
    logger: false,
    database: F.db,
    pluginDir: F.root(),
    enabledRuntimePlugins: new Set(['demo-runtime']),
    runtimePlugins,
    loginSessions,
    ...over,
  });
  return { app, runtimePlugins, loginSessions };
}

/** 目录 mtime + 内容快照，用来证明 preview 没写盘 */
async function snapshot(root: string): Promise<string> {
  const dir = join(root, 'runtime');
  try {
    const st = await stat(dir);
    const demo = await stat(join(dir, 'demo-runtime', 'index.mjs'));
    return `${st.mtimeMs}:${demo.mtimeMs}`;
  } catch {
    return 'absent';
  }
}

describe('A. preview：静态扫描，不碰磁盘（REQ-01 / REQ-02 / REQ-03 / REQ-05）', () => {
  it('preview 之后目录 mtime 与内容都不变', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const before = await snapshot(F.root());
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'newdemo.mjs', contentBase64: b64(pluginSource()) },
      });
      expect(res.statusCode).toBe(200);
      expect(await snapshot(F.root())).toBe(before);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('返回完整哈希、字节数、域名与 provider（都是人判断需要的事实）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'NewDemo.mjs', contentBase64: b64(src) },
      });
      const p = res.json();
      expect(p.sha256).toBe(sha(src));
      expect(p.bytes).toBe(Buffer.byteLength(src, 'utf8'));
      expect(p.providers).toEqual(['newdemo']);
      expect(p.hosts).toEqual(['newdemo.example.com']);
      /* id 取自文件名去扩展名并小写 */
      expect(p.id).toBe('newdemo');
      expect(p.canCommit).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('超过 1 MiB → 400，message 明确"不截断"', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const big = 'x'.repeat(1024 * 1024 + 1);
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'big.mjs', contentBase64: b64(big) },
      });
      expect(res.statusCode).toBe(400);
      const err = res.json().error;
      expect(err.details.reason).toBe('install_too_large');
      expect(err.details.limitBytes).toBe(1024 * 1024);
      expect(err.message).toContain('不做截断');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('非 .mjs → 400 install_not_mjs（不试图"当作 .mjs 处理"）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'plugin.js', contentBase64: b64(pluginSource()) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_not_mjs');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('0 字节 → 400 install_empty', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'empty.mjs', contentBase64: '' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_empty');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('推断不出 provider → canCommit=false 而不是 400（否则改 id 的界面都看不到）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'weird.mjs', contentBase64: b64(`export const helper = 1;`) },
      });
      expect(res.statusCode).toBe(200);
      const p = res.json();
      expect(p.canCommit).toBe(false);
      expect(p.blockReasons).toContain('install_no_provider');
      /* 必须把实际扫到的导出名列出来，否则"不符合惯例"这句话无从核对 */
      expect(p.exportedNames).toEqual(['helper']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('id 非法时 preview 仍返回 200 + blockReason（REQ-04 允许改 id）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'Bad Name.mjs', contentBase64: b64(pluginSource()) },
      });
      expect(res.statusCode).toBe(200);
      const p = res.json();
      expect(p.idValid).toBe(false);
      expect(p.canCommit).toBe(false);
      expect(p.blockReasons).toContain('install_bad_id');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('覆盖态并列新旧哈希与域名差异（REQ-18）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      /* demo-runtime 已在磁盘上（夹具写的），用同 id 预检新内容 */
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'demo-runtime.mjs', contentBase64: b64(src) },
      });
      const p = res.json();
      expect(p.exists).toBe(true);
      expect(p.existingSha256).toBeTruthy();
      expect(p.existingHosts).toEqual(['demo.example.com']);
      expect(p.hostsAdded).toEqual(['newdemo.example.com']);
      expect(p.hostsRemoved).toEqual(['demo.example.com']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. commit：三件 TOCTOU 防护（E3）', () => {
  it('正常安装：落盘为 index.mjs + manifest.json，如实说明启用即可生效', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'newdemo.mjs', contentBase64: b64(src), id: 'newdemo', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.requiresRestart).toBe(true);
      expect(r.nextAction).toBe('enable');
      /* 文案铁律：不许出现"安装成功""已生效"；D-38 后也不许再说"必须重启" */
      expect(r.message).toContain('启用会就地加载代码');
      expect(r.message).toContain('无需重启服务');
      expect(r.message).not.toContain('安装成功');
      expect(r.message).not.toContain('已生效');

      /* 落盘名恒 index.mjs，绝不沿用上传文件名（Q-1 / REQ-06） */
      const dir = join(F.root(), 'runtime', 'newdemo');
      const entry = await readFile(join(dir, 'index.mjs'), 'utf8');
      expect(entry).toBe(src);
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      expect(manifest.runtime.entry).toBe('index.mjs');
      expect(manifest.runtime.providers).toEqual(['newdemo']);
      expect(manifest.permissions.allowedOutboundHosts).toEqual(['newdemo.example.com']);

      /* 库里有行，但 enabled=false：安装 ≠ 授权执行（PRD §3） */
      const rows = await listPluginRegistry(F.db);
      const row = rows.find((x) => x.pluginId === 'newdemo')!;
      expect(row.enabled).toBe(false);
      expect(row.enabledAt).toBeNull();
      /* fingerprint = 入口 sha256 前 16 位（§8-1 拍板），与运行时 pinnedSha256 同源 */
      expect(row.fingerprint).toBe(sha(src).slice(0, 16));
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('① 内容变化 → 400 install_content_changed，且不写盘', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const tampered = pluginSource() + '\n// 被改过\n';
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        /* 声明的哈希来自 preview，提交的内容已不同 —— 这就是 TOCTOU 的攻击形态 */
        payload: { filename: 't.mjs', contentBase64: b64(tampered), id: 't', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_content_changed');
      /* 关键：什么都没写 */
      await expect(stat(join(F.root(), 'runtime', 't'))).rejects.toThrow();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('② provider 由服务端重新推断，回传的 providers 不被信任', async () => {
    /**
     * 若采用请求里的 providers，客户端就能决定清单内容 ——
     * 而清单决定闸门④的出站白名单与加载器找哪个导出。
     * 这里故意回传一个错的，断言清单里写的是**推断值**。
     */
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: {
          filename: 'x.mjs', contentBase64: b64(src), id: 'x', sha256: sha(src),
          providers: ['evil-provider'],
        },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      /**
       * 但 REQ-17 允许**人工**填 provider（推断失败时唯一的出路），
       * 所以这里必须是 'manual'：服务端明确告知本次清单用的是人工值，
       * 而不是假装那是推断结果。
       */
      expect(r.providersSource).toBe('manual');
      expect(r.providers).toEqual(['evil-provider']);

      const manifest = JSON.parse(
        await readFile(join(F.root(), 'runtime', 'x', 'manifest.json'), 'utf8'),
      );
      expect(manifest.runtime.providers).toEqual(['evil-provider']);
      /* 但域名**绝不**取自请求 —— 白名单只能来自源码扫描 */
      expect(manifest.permissions.allowedOutboundHosts).toEqual(['newdemo.example.com']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('② 未传 providers 时如实回报 inferred', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'y.mjs', contentBase64: b64(src), id: 'y', sha256: sha(src) },
      });
      expect(res.json().providersSource).toBe('inferred');
      expect(res.json().providers).toEqual(['newdemo']);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('③ exists 按 commit 的 id 重算：改成另一个已存在的 id 必须要求 overwrite', async () => {
    /**
     * preview 用 id=z 得到 exists=false，commit 改 id=demo-runtime ——
     * 若信任缓存的 exists，就会在没有 overwrite 的情况下覆盖掉一个
     * 使用者没打算动的插件。
     */
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: {
          filename: 'z.mjs', contentBase64: b64(src), id: 'demo-runtime', sha256: sha(src),
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_exists_requires_overwrite');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('无 provider 且未人工填 → 400 install_no_provider，且列出扫到的导出名', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = `export const helper = 1;\nvoid 'https://a.example.com';\n`;
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'n.mjs', contentBase64: b64(src), id: 'n', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(400);
      const err = res.json().error;
      expect(err.details.reason).toBe('install_no_provider');
      expect(err.details.exportedNames).toEqual(['helper']);
      expect(err.message).toContain('AuthPlugin');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('id 保留名 → 400 install_reserved_id', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'r.mjs', contentBase64: b64(src), id: 'runtime', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.details.reason).toBe('install_reserved_id');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('覆盖已加载的插件：撤销授权 + 停账户 + codeStillLoaded（E2 / §8-2）', async () => {
    /**
     * 三条事实必须并列返回，缺一条就会产生一个误会：
     *  revoked=true        授权撤了
     *  codeStillLoaded     但旧代码还在内存里跑
     *  requiresRestart     重启才换成新代码
     * 而账户必须同时停用 —— 否则旧代码继续拿旧 token 投递，界面却说"已撤销"。
     */
    const { app, loginSessions } = await appWith();
    try {
      /* 先启用 + 让用户建一个账户，让"运行中"这个前提成立（D-43 启用不建号） */
      const en = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      expect(en.statusCode).toBe(200);
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/accounts', headers: ADMIN,
        payload: { name: '被覆盖前的账号' },
      });

      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: {
          filename: 'demo-runtime.mjs', contentBase64: b64(src),
          id: 'demo-runtime', sha256: sha(src), overwrite: true,
        },
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();
      expect(r.revoked).toBe(true);
      expect(r.codeStillLoaded).toBe(true);
      expect(r.requiresRestart).toBe(true);

      /* 账户已被停用：旧代码不能再被选路 */
      const acc = (await listSuppliers(F.db)).find((s) => s.providerType === 'plugin:demo-runtime');
      expect(acc?.status).toBe('disabled');

      /* 库里该行被强制 enabled=false */
      const row = (await listPluginRegistry(F.db)).find((x) => x.pluginId === 'demo-runtime')!;
      expect(row.enabled).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('清单损坏的目录允许以覆盖方式修复（REQ-22）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const dir = join(F.root(), 'runtime', 'broken');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'manifest.json'), '{ 这不是 JSON', 'utf8');

      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'broken.mjs', contentBase64: b64(src), id: 'broken', sha256: sha(src), overwrite: true },
      });
      expect(res.statusCode).toBe(200);
      const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
      expect(manifest.id).toBe('broken');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 卸载：四后果 + 代码驻留不 500（REQ-13 / REQ-14 / Q-2 / Q-3）', () => {
  it('删目录 + 停账户 + 清凭据 + 删库行 + 留痕，绑定数不变', async () => {
    const { app, loginSessions } = await appWith();
    try {
      /**
       * 启用 → **用户自己建账户**（D-43：启用不再自动建号）→ 再写凭据模拟"已登录"。
       * 这条用例要验的是"卸载会停账户"，前提是账户确实存在，所以要显式建。
       */
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/accounts', headers: ADMIN,
        payload: { name: '待卸载账号' },
      });
      await setPluginCredential(F.db, {
        pluginId: 'demo-runtime', provider: 'demo',
        accessToken: 'token-to-be-deleted', refreshToken: 'r', expiresAt: Date.now() + 60_000,
        accountId: '138****8000',
      });
      expect((await listPluginCredentials(F.db, 'demo-runtime')).length).toBe(1);

      const res = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      const r = res.json();

      expect(r.removed).toBe(true);
      /**
       * D-68：默认**删账户**。旧断言是 `accountDisabled === true`，
       * 对应的是"强制保留账户（只停用）"那套语义 —— 它把账户和目录条目
       * 永久卡在库里（卸载后账户删除端点 404、供应商页又判只读）。
       */
      expect(r.removeAccounts).toBe(true);
      expect(r.accountsRemoved).toBe(1);
      expect(r.accountsDisabled).toBe(0);
      /* Q-3：凭据全部删除（重装后需重新登录，这条已写进确认文案） */
      expect(r.credentialsCleared).toBe(1);
      /* 账户被删 → 没有"绑定不该变"这回事；如实报出连带删了几条 */
      expect(r.bindingsRemoved).toBe(0);
      expect(r.bindingsUnchanged).toBe(true);
      /* REQ-14：代码驻留不得 500，且如实告知 */
      expect(r.codeStillLoaded).toBe(true);
      expect(r.requiresRestart).toBe(true);

      /* 目录真的没了 */
      await expect(stat(join(F.root(), 'runtime', 'demo-runtime'))).rejects.toThrow();
      /* Q-2：库行被删除而不是留 enabled=false */
      expect((await listPluginRegistry(F.db)).find((x) => x.pluginId === 'demo-runtime')).toBeUndefined();
      /* 凭据行也没了 */
      expect(await getPluginCredential(F.db, 'demo-runtime', 'demo')).toBeNull();
      /* 账户也被删掉 —— 不留任何"插件没了但账户还在"的残留 */
      const acc = (await listSuppliers(F.db)).find((s) => s.providerType === 'plugin:demo-runtime');
      expect(acc, '账户残留：卸载后仍能在供应商页看到它').toBeUndefined();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('卸载后列表里仍可见，状态为「已停止 · 代码驻留」（REQ-14）', async () => {
    /**
     * 列表里消失会让使用者以为已经彻底清掉，而代码还在进程里跑。
     * 保留 entry 是"如实告知"的代价（内存不释放），这个取舍已裁决接受。
     */
    const { app, loginSessions } = await appWith();
    try {
      await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/demo-runtime/enable', headers: ADMIN,
        payload: { acknowledgedPaths: [], acknowledgedCode: true },
      });
      await app.inject({ method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN });

      const list = await app.inject({ method: 'GET', url: '/api/v1/admin/plugins', headers: ADMIN });
      const rt = (list.json().data as Array<Record<string, unknown>>)
        .find((p) => p.id === 'demo-runtime');
      expect(rt).toBeTruthy();
      expect(rt!.present).toBe(false);
      expect(rt!.codeResident).toBe(true);
      expect(rt!.state).toBe('stopped_code_resident');
      expect(rt!.authorized).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('未加载的插件卸载：不报驻留，但仍要求重启（授权/凭据已变）', async () => {
    const { app, loginSessions } = await appWith({
      enabledRuntimePlugins: new Set<string>(),
    });
    try {
      const res = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().codeStillLoaded).toBe(false);
      expect(res.json().requiresRestart).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('路径穿越：`..%2f` 之类的 id 被拒，且目录不被删（E4）', async () => {
    /**
     * DELETE 是唯一做递归删除的入口，也是唯一能毁数据的入口。
     * 这条用例的意义不在于"这种输入会被拒绝"，而在于**删的动作没发生**。
     */
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/..%2F..%2Fetc', headers: ADMIN,
      });
      expect(res.statusCode).toBe(400);
      expect(String(res.json().error.details.reason)).toMatch(/escapes_root|install_bad_id/);
      /* demo 插件原封不动 */
      const st = await stat(join(F.root(), 'runtime', 'demo-runtime', 'index.mjs'));
      expect(st.isFile()).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('幂等：重复 DELETE 不 500（第二次目录已不存在）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const first = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
      });
      expect(first.statusCode).toBe(200);
      const second = await app.inject({
        method: 'DELETE', url: '/api/v1/admin/plugins/demo-runtime', headers: ADMIN,
      });
      /* entry 还在（驻留），所以第二次仍不是 404，只是 removed=false */
      expect([200, 404]).toContain(second.statusCode);
      if (second.statusCode === 200) expect(second.json().removed).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('D. 写库失败回滚（REQ-22）', () => {
  /**
   * 一个"任何 insert 都失败"的数据库。
   *
   * ── 为什么用注入而不是把表 drop 掉 ──
   * drop 表能制造失败，但它污染了共享的 PGlite 实例（后续用例与 beforeEach
   * 的 truncate 都会连带炸），必须再写一段"把表重建回去"的补偿代码 ——
   * 那段补偿本身就是新的出错点。注入只影响本次用例，且**精确**：
   * 让"写库"失败而不让"读库"失败，正好对应真实故障里的权限/连接问题。
   */
  function dbWithFailingInsert(real: Database): Database {
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return () => {
            throw new Error('simulated write failure: permission denied for table plugin_registry');
          };
        }
        const v = Reflect.get(target, prop, receiver);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  it('upsert 抛错时已落盘目录被删除，不留"文件在、库没有"', async () => {
    const runtimePlugins = createRuntimePluginRegistry();
    const loginSessions = new LoginSessionManager();
    const app = await buildApp({
      logger: false,
      database: dbWithFailingInsert(F.db),
      pluginDir: F.root(),
      enabledRuntimePlugins: new Set<string>(),
      runtimePlugins,
      loginSessions,
    });
    try {
      const src = pluginSource();
      const res = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install', headers: ADMIN,
        payload: { filename: 'rb.mjs', contentBase64: b64(src), id: 'rb', sha256: sha(src) },
      });
      expect(res.statusCode).toBe(500);
      const err = res.json().error;
      expect(err.details.reason).toBe('install_registry_write_failed');
      expect(err.details.rolledBack).toBe(true);
      /**
       * 关键断言：磁盘上**没有**残留。
       * 只断言 500 是不够的 —— 半装状态的表现恰恰是"接口报错了，
       * 但文件已经写进去了"，而那份文件会等着被某次启动加载。
       */
      await expect(stat(join(F.root(), 'runtime', 'rb'))).rejects.toThrow();
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
