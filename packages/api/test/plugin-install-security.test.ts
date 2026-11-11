/**
 * 插件安装/卸载的**安全边界**（独立验证，不是复述工程師的结论）。
 *
 * ── 为什么这批用例必须自己写一遍 ──
 * `plugin-install.test.ts` 里已经有一条「`..%2f` 之类的 id 被拒」，而它
 * 只验了一个字符串、一条路径。安全边界的失效方式恰恰是"我测的那个挡住了，
 * 邻接的那个没挡"：前缀相同的兄弟目录（`x-evil` vs `x`）、大小写变体、
 * 双重编码、Windows 尾点别名（`x.` 与 `x` 在 NTFS 上是同一项）——
 * 它们都**能被白名单正则放过去**，只能靠 `resolve` 后比对父目录挡住。
 *
 * 所以这里的做法是：把一串**同族**输入一次跑完，并且每条都断言
 * 「原本的插件目录还在」—— 只断言状态码 400 是不够的：
 * 一个先删后校验的实现同样会返回 400，而数据已经没了。
 *
 * 另外两条不靠读代码能得出的结论：
 *   ① preview 与 commit **都不执行**插件代码（commit 更容易漏，因为它要落盘）；
 *   ② 1 MiB 的边界在两阶段上**都必须一致**（preview 放行、commit 拒绝，
 *      会让前端拿到 canCommit=true 然后必然失败）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildApp } from '@airouter/api';
import { createRuntimePluginRegistry, LoginSessionManager } from '@airouter/plugins';
import type { Database } from '@airouter/storage';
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

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');
const sha = (text: string): string =>
  createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/** 一段内容确定、provider 与域名都可辨识的插件源码 */
function source(provider = 'Newdemo'): string {
  return `
export const ${provider}AuthPlugin = async () => ({});
fetch('https://newdemo.example.com/v1');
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

/** 夹具写进去的那个插件，是"不该被误删"的标尺 */
async function originalIntact(): Promise<boolean> {
  try {
    const st = await stat(join(F.root(), 'runtime', 'demo-runtime', 'index.mjs'));
    return st.isFile();
  } catch {
    return false;
  }
}

describe('A. 路径穿越：DELETE 是唯一递归删目录的入口，逐族验证（E4）', () => {
  /**
   * 这一族输入按"为什么可能漏"分组：
   *   - 相对路径跳出 → 靠 `resolve` 后比对父目录
   *   - 百分号编码     → 靠框架解码后再校验（解码顺序错就漏）
   *   - 前缀兄弟目录   → 靠 `base + sep` 而不是 `base`（少个 sep 就漏）
   *   - 保留名         → 靠 `RESERVED_PLUGIN_IDS`
   *   - Windows 尾点/尾空格 → `x.` 与 `x` 在 NTFS 上是同一项，正则不挡
   */
  const HOSTILE_IDS = [
    '..',
    '../..',
    '../../etc',
    '..%2F..%2Fetc',
    '%2e%2e%2f%2e%2e%2fetc',
    '%252e%252e%252fetc',
    'demo-runtime%2F..%2F..',
    'demo-runtime-evil',
    'demo-runtimex',
    'runtime',
    'RUNTIME',
    'README',
    'ReadMe',
    '.staging-abc',
    'x.',
    'x ',
    'x..',
    'C%3A%5CWindows',
    '%5C%5Cserver%5Cshare',
    'a%00b',
    'Demo-Runtime',
  ];

  it('全部被拒（或安全地判为不存在），且原插件目录**未被删除**', async () => {
    const { app, loginSessions } = await appWith();
    try {
      for (const id of HOSTILE_IDS) {
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/v1/admin/plugins/${id}`,
          headers: ADMIN,
        });
        /**
         * 400 = 主动拒绝；404 = 当作"不存在"。两者都安全。
         * 但 **不能是 200** —— 那意味着它删掉了某个东西。
         */
        expect([400, 404], `id=${JSON.stringify(id)} 返回了 ${res.statusCode}`).toContain(
          res.statusCode,
        );
        /* 每一轮都查：一条恶意请求不该在后续轮次才生效 */
        expect(await originalIntact(), `id=${JSON.stringify(id)} 之后原插件被删了`).toBe(true);
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('前缀兄弟目录不会被当成目标：存在 x 时 DELETE x-evil 不动 x', async () => {
    /**
     * 这条专打 `startsWith(root)` 漏写 `sep` 的写法：
     * `.../runtime/x-evil`.startsWith(`.../runtime/x`) 为 **true**，
     * 于是 `x-evil` 会被解析成"在 x 里面"，递归删除就会删掉 x 的内容。
     * 只有 `startsWith(base + sep)` 才对。
     */
    const { app, loginSessions } = await appWith();
    try {
      const src = source('Sibling');
      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: { filename: 'x.mjs', contentBase64: b64(src), id: 'x', sha256: sha(src) },
      });
      expect(ins.statusCode).toBe(200);
      expect(existsSync(join(F.root(), 'runtime', 'x', 'index.mjs'))).toBe(true);

      const del = await app.inject({
        method: 'DELETE',
        url: '/api/v1/admin/plugins/x-evil',
        headers: ADMIN,
      });
      expect([400, 404]).toContain(del.statusCode);
      /* x 必须完好：它既不该被删，也不该被"当成 x-evil 的父目录"处理 */
      expect(existsSync(join(F.root(), 'runtime', 'x', 'index.mjs'))).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('install 的 id 同样过校验（写盘比删盘更容易被漏掉）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      /**
       * 注意 `x.` **不在**这一组里：它满足 `PLUGIN_ID_RE`，且实测在本机
       * 会落成**独立目录** `x.`（与 `x` 不是一个项），所以它不是穿越，
       * 只是一个不好看的名字。把它塞进"必须拒绝"的清单会变成一条错断言。
       */
      const src = source();
      for (const id of ['..', '../..', 'runtime', 'README', 'Bad Id']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install',
          headers: ADMIN,
          payload: { filename: 'a.mjs', contentBase64: b64(src), id, sha256: sha(src) },
        });
        expect(res.statusCode, `id=${JSON.stringify(id)}`).toBe(400);
        expect(['install_bad_id', 'install_reserved_id']).toContain(
          res.json().error.details.reason,
        );
      }
      /* 什么都没写进去 */
      const entries = await readdir(join(F.root(), 'runtime'));
      expect(entries.filter((e) => e.startsWith('.staging'))).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('B. 不执行插件代码：preview 与 commit 都要证（REQ-02）', () => {
  /**
   * 用**全局副作用**观测，而不是"检查模块缓存"：
   * Node 没有稳定的公开 API 能读 ESM 缓存（`process.moduleLoadList` 需要
   * `--expose-internals`），而"缓存恰好看不到"只能说明这一次没命中。
   * 让被测源码在被执行时写一个全局标记，标记不存在才是真正证明"没执行"。
   *
   * commit 单独再测一次：preview 只扫文本很容易做到不执行，
   * 而 commit 要落盘、要建清单，是"为了校验先 import 一下"最容易混进来的地方。
   */
  const MARK = '__airouter_install_probe_executed__';

  function clearMark(): void {
    delete (globalThis as Record<string, unknown>)[MARK];
  }
  function markSet(): boolean {
    return (globalThis as Record<string, unknown>)[MARK] !== undefined;
  }

  /** 顶层就 throw：一旦被 import，整个请求会 500 而不是 200 */
  const EXPLODING = `
throw new Error('安装器执行了插件代码');
export const BoomAuthPlugin = () => ({});
`;

  it('preview：顶层 throw 的插件仍能分析，且全局标记未被写入', async () => {
    clearMark();
    const { app, loginSessions } = await appWith();
    try {
      const src = `
        globalThis.${MARK} = 'preview-executed';
        export const SneakyAuthPlugin = () => ({});
      `;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'sneaky.mjs', contentBase64: b64(src) },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().providers).toEqual(['sneaky']);
      expect(markSet()).toBe(false);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('commit：同样不执行，且落盘的字节与上传的字节逐字节相同', async () => {
    clearMark();
    const { app, loginSessions } = await appWith();
    try {
      const src = `
        globalThis.${MARK} = 'commit-executed';
        export const MarkAuthPlugin = () => ({});
        fetch('https://mark.example.com');
      `;
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'mark.mjs',
          contentBase64: b64(src),
          id: 'mark',
          sha256: sha(src),
        },
      });
      expect(res.statusCode).toBe(200);
      expect(markSet()).toBe(false);

      /**
       * 落盘字节必须与哈希钉住的那份**逐字节**相同。
       * 只比字符串内容会漏掉 BOM / CRLF / 编码往返造成的差异 ——
       * 那种差异只表现为闸门②的 `sha256_mismatch`，看着像文件拷坏了。
       */
      const onDisk = await readFile(join(F.root(), 'runtime', 'mark', 'index.mjs'));
      expect(createHash('sha256').update(onDisk).digest('hex')).toBe(sha(src));
      expect(onDisk.equals(Buffer.from(src, 'utf8'))).toBe(true);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('preview 完全不碰磁盘：连 runtime 目录都不该被创建', async () => {
    /**
     * mtime 断言只能证明"已有文件没被改"。若 preview 顺手 `mkdir -p runtime`，
     * mtime 断言（比的是子目录）依然通过，而磁盘已经被动过。
     * 所以这里把整个 runtime 目录删掉，再看它有没有被重建。
     */
    const { rm } = await import('node:fs/promises');
    await rm(join(F.root(), 'runtime'), { recursive: true, force: true });
    const { app, loginSessions } = await appWith();
    try {
      expect(existsSync(join(F.root(), 'runtime'))).toBe(false);
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'nope.mjs', contentBase64: b64(EXPLODING) },
      });
      expect(res.statusCode).toBe(200);
      expect(existsSync(join(F.root(), 'runtime'))).toBe(false);
      /* 插件根目录本身也不该多出任何东西（比如临时上传目录） */
      expect(await readdir(F.root())).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});

describe('C. 1 MiB 上限：边界值在两阶段上必须一致（REQ-03）', () => {
  const LIMIT = 1024 * 1024;

  /** 构造**恰好** n 字节、且仍是合法 magpie 插件形状的源码 */
  function exactly(n: number): string {
    const head = `export const BigAuthPlugin = () => ({});\nfetch('https://big.example.com');\n//`;
    return head + 'a'.repeat(Math.max(0, n - head.length));
  }

  it('恰好 1,048,576 字节：preview 与 commit 都放行，落盘大小逐字节相等', async () => {
    const src = exactly(LIMIT);
    expect(Buffer.byteLength(src, 'utf8')).toBe(LIMIT);
    const { app, loginSessions } = await appWith();
    try {
      const pv = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'edge.mjs', contentBase64: b64(src) },
      });
      expect(pv.statusCode).toBe(200);
      expect(pv.json().bytes).toBe(LIMIT);
      expect(pv.json().canCommit).toBe(true);

      const ins = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install',
        headers: ADMIN,
        payload: {
          filename: 'edge.mjs',
          contentBase64: b64(src),
          id: 'edge',
          sha256: sha(src),
        },
      });
      expect(ins.statusCode).toBe(200);
      const st = await stat(join(F.root(), 'runtime', 'edge', 'index.mjs'));
      expect(st.size).toBe(LIMIT);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  }, 30_000);

  it('1,048,577 字节：400 install_too_large，且**不落盘**（两个阶段都不写）', async () => {
    const src = exactly(LIMIT + 1);
    expect(Buffer.byteLength(src, 'utf8')).toBe(LIMIT + 1);
    const { app, loginSessions } = await appWith();
    try {
      for (const url of [
        '/api/v1/admin/plugins/install/preview',
        '/api/v1/admin/plugins/install',
      ]) {
        const res = await app.inject({
          method: 'POST',
          url,
          headers: ADMIN,
          payload: {
            filename: 'over.mjs',
            contentBase64: b64(src),
            id: 'over',
            sha256: sha(src),
          },
        });
        expect(res.statusCode, url).toBe(400);
        const err = res.json().error;
        expect(err.details.reason).toBe('install_too_large');
        expect(err.details.bytes).toBe(LIMIT + 1);
        expect(err.details.limitBytes).toBe(LIMIT);
        /* 超限不做截断：截断后的代码永不会等于源哈希，加载必然 mismatch */
        expect(err.message).toContain('不做截断');
      }
      expect(existsSync(join(F.root(), 'runtime', 'over'))).toBe(false);
      const entries = await readdir(join(F.root(), 'runtime'));
      expect(entries.filter((e) => e.startsWith('.staging'))).toEqual([]);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  }, 30_000);

  it('base64 体积约 1.37×：1 MiB 内容不会撞全局 64 MiB bodyLimit', async () => {
    /**
     * 上限作用在**解码后**字节数上，路由级不设 bodyLimit，靠全局兜底。
     * 1 MiB → 约 1.33 MiB base64，离 64 MiB 很远；这条用例的价值是
     * 钉住"没有人在路由上误加一个更小的 bodyLimit"，那种改动的表现是
     * 正常的 1 MiB 文件突然 413，而 message 会说"请求体过大"。
     */
    const src = exactly(LIMIT);
    const payload = { filename: 'big.mjs', contentBase64: b64(src) };
    expect(payload.contentBase64.length).toBeGreaterThan(LIMIT);
    expect(payload.contentBase64.length).toBeLessThan(2 * LIMIT);
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload,
      });
      expect(res.statusCode).toBe(200);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  }, 30_000);
});

describe('D. 类型 / 空文件 / id 校验（REQ-03 / REQ-04）', () => {
  it('非 .mjs 一律 400 install_not_mjs（大小写不敏感地接受，其余拒绝）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      for (const filename of ['a.js', 'a.ts', 'a.mjs.txt', 'a', 'a.MJSX', '.mjsx']) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install/preview',
          headers: ADMIN,
          payload: { filename, contentBase64: b64(src) },
        });
        expect(res.statusCode, filename).toBe(400);
        expect(res.json().error.details.reason, filename).toBe('install_not_mjs');
      }
      /* 大写扩展名应当被接受（文件名来自各平台，不该按大小写惩罚） */
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'A.MJS', contentBase64: b64(src) },
      });
      expect(ok.statusCode).toBe(200);
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('0 字节与"缺字段"都拒（两者共用 install_empty，message 才是区分点）', async () => {
    /**
     * 实测：真正 0 字节的文件，前端只能传 `contentBase64: ''`，
     * 而 `''` 与"根本没传这个字段"在解码前无法区分 —— 于是 message 是
     * 「缺少 `filename` 或 `contentBase64`」而不是「0 字节」。
     * reason 相同（install_empty），所以不影响调用方分支，但**文案指错了方向**：
     * 使用者确实选了文件，只是文件是空的。这条已在 gaps 报告里登记。
     *
     * 能走到"解码后 0 字节"分支的只有纯空白串，它的 message 是对的。
     */
    const { app, loginSessions } = await appWith();
    try {
      const empty = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'empty.mjs', contentBase64: '' },
      });
      expect(empty.statusCode).toBe(400);
      expect(empty.json().error.details.reason).toBe('install_empty');

      /* 只有空白字符的 base64：过正则但解码后 0 字节 → 这一支的文案是对的 */
      const blank = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'blank.mjs', contentBase64: '   ' },
      });
      expect(blank.statusCode).toBe(400);
      expect(blank.json().error.details.reason).toBe('install_empty');
      expect(blank.json().error.message).toContain('0 字节');
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('保留名 runtime / readme 报 reserved_id（大小写都认），非法字符报 bad_id', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const src = source();
      const cases: Array<[string, string]> = [
        ['runtime', 'install_reserved_id'],
        ['RUNTIME', 'install_reserved_id'],
        ['readme', 'install_reserved_id'],
        ['ReadMe', 'install_reserved_id'],
        ['-leading', 'install_bad_id'],
        ['.leading', 'install_bad_id'],
        ['_leading', 'install_bad_id'],
        ['has space', 'install_bad_id'],
        ['has/slash', 'install_bad_id'],
        ['has\\backslash', 'install_bad_id'],
        ['UPPER', 'install_bad_id'],
      ];
      for (const [id, reason] of cases) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install',
          headers: ADMIN,
          payload: { filename: 'p.mjs', contentBase64: b64(src), id, sha256: sha(src) },
        });
        expect(res.statusCode, `id=${id}`).toBe(400);
        expect(res.json().error.details.reason, `id=${id}`).toBe(reason);
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('preview 对非法 id 返回 200 + blockReason（REQ-04 允许在页面上改 id）', async () => {
    /**
     * 用 400 挡在预检门口，使用者连"改 id"的输入框都看不到，
     * 只能回去改文件名重传 —— 那是把一个可修复的输入问题变成了一次往返。
     */
    const { app, loginSessions } = await appWith();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/plugins/install/preview',
        headers: ADMIN,
        payload: { filename: 'Bad Name(1).mjs', contentBase64: b64(source()) },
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
});

describe('E. base64 传输形态（REQ-16：JSON + base64，不用 multipart）', () => {
  /**
   * 前端用 `FileReader.readAsDataURL`，产出的串**不换行、无尾随空白**，
   * 所以下面这些形态在浏览器路径上不会出现。但服务端协议是公开的，
   * 任何脚本/curl 都可能送进 MIME 风格（76 列 CRLF）或带尾换行的串。
   * 校验规则必须**自洽**：内部换行允许而尾部换行拒绝，是一条会咬人的不对称。
   */
  function wrapped(text: string, width: number, eol: string): string {
    const std = b64(text);
    return std.replace(new RegExp(`(.{${width}})`, 'g'), `$1${eol}`);
  }

  it('带 padding 时：MIME 折行与尾随空白同样被接受（GAP-05 已修）', async () => {
    /**
     * ── 这条原本钉的是**缺陷**，现在钉的是修复 ──
     *
     * 旧行为：`BASE64_RE` 要求 `=` 紧贴串尾，于是原文件长度 %3 != 0
     * （base64 带 padding）时，任何尾随的 `\r\n` / `\n` / 空格都会把 `=`
     * 从串尾挤开 → 400。而不带 padding 的串则允许内部换行也允许尾随换行。
     * 同一个协议，接受与否取决于源文件长度 —— 而浏览器路径
     * （`readAsDataURL`，不折行不尾随）永远撞不上，所以这个分歧长期隐形，
     * 只有 MIME 风格（76 列 CRLF）的外部脚本会撞，且报的还是
     * 「不是合法的 base64，不要传文件路径或文本内容」—— 指错方向。
     *
     * 现在：解码前先 `trim()`，只留下内部空白（那本就合法）。
     * 于是 padding 与无 padding 两条路径的行为**一致**了。
     */
    /* 找一个"带 padding 且长度是 76 倍数"的源码，MIME 折行才有意义 */
    let src = '';
    for (let n = 0; n < 400; n += 1) {
      const candidate = `export const ZAuthPlugin = () => ({});\nfetch('https://z.example.com');\n//${'a'.repeat(n)}`;
      const std = b64(candidate);
      if (std.endsWith('=') && std.length % 76 === 0) {
        src = candidate;
        break;
      }
    }
    expect(src, '没能构造出带 padding 且长度对齐 76 的样本').not.toBe('');
    const std = b64(src);
    expect(std.endsWith('=')).toBe(true);

    const { app, loginSessions } = await appWith();
    try {
      /* 原样（无尾随空白）→ 接受 */
      const plain = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'z.mjs', contentBase64: std },
      });
      expect(plain.statusCode).toBe(200);

      /* MIME 76 列 CRLF → 接受，且解出的哈希与原始内容一致 */
      const crlf = std.replace(/(.{76})/g, '$1\r\n');
      const mimeRes = await app.inject({
        method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
        payload: { filename: 'z.mjs', contentBase64: crlf },
      });
      expect(mimeRes.statusCode, 'MIME 折行是合法 base64 形态，不该因 padding 被拒').toBe(200);
      expect(mimeRes.json().sha256).toBe(sha(src));

      /* 单纯尾随换行 / 空格 → 同样接受 */
      for (const tail of ['\r\n', '\n', '   ', '\t\r\n']) {
        const trailing = await app.inject({
          method: 'POST', url: '/api/v1/admin/plugins/install/preview', headers: ADMIN,
          payload: { filename: 'z.mjs', contentBase64: std + tail },
        });
        expect(trailing.statusCode, `尾随 ${JSON.stringify(tail)} 应被接受`).toBe(200);
        expect(trailing.json().sha256).toBe(sha(src));
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('无 padding 时：内部换行、尾随换行/空格都被接受', async () => {
    /**
     * 上一条钉住了"带 padding 会被尾随空白破坏"。这一条证明**不带 padding** 时
     * 同一批形态都能通过 —— 也就是说拒绝的原因不是"换行"，而是 `=` 的位置。
     * 两条并排看，缺陷的形状才清楚：规则不是"拒绝多余空白"，
     * 而是"`=` 必须紧贴串尾"这个实现细节意外泄漏到了协议上。
     */
    const src = `export const WAuthPlugin = () => ({});\nfetch('https://w.example.com');\n//${'z'.repeat(200)}`;
    const std = b64(src);
    expect(std.endsWith('=')).toBe(false);
    const { app, loginSessions } = await appWith();
    try {
      const forms = [
        ['plain', std],
        ['mime76-crlf', wrapped(src, 76, '\r\n')],
        ['wrap40-lf', wrapped(src, 40, '\n')],
        ['trailing-crlf', std + '\r\n'],
        ['trailing-space', std + ' '],
      ] as const;
      for (const [name, value] of forms) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install/preview',
          headers: ADMIN,
          payload: { filename: 'w.mjs', contentBase64: value },
        });
        expect(res.statusCode, name).toBe(200);
        /* 每一种都必须解出**同一份**字节，否则哈希会对不上 */
        expect(res.json().sha256, name).toBe(sha(src));
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('非法字符被拒（不静默丢弃：静默丢弃会解出一段"短了一截"的源码）', async () => {
    const src = source();
    const std = b64(src);
    const { app, loginSessions } = await appWith();
    try {
      for (const bad of [std.slice(0, 20) + '!' + std.slice(21), std.slice(0, 20) + '*' + std.slice(21)]) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install/preview',
          headers: ADMIN,
          payload: { filename: 'bad.mjs', contentBase64: bad },
        });
        expect(res.statusCode).toBe(400);
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });

  it('非字符串 / 缺字段 / null body 全部安全地 400（不 500）', async () => {
    const { app, loginSessions } = await appWith();
    try {
      const payloads: unknown[] = [
        {},
        { filename: 'a.mjs' },
        { contentBase64: 'eA==' },
        { filename: 123, contentBase64: 'eA==' },
        { filename: 'a.mjs', contentBase64: 42 },
        { filename: 'a.mjs', contentBase64: ['eA=='] },
        null,
      ];
      for (const payload of payloads) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/plugins/install/preview',
          headers: ADMIN,
          payload: payload as never,
        });
        expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      }
    } finally {
      loginSessions.dispose();
      await app.close();
    }
  });
});
