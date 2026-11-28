/**
 * 运行时插件的**更新检查**（D-62）。
 *
 * ── 这个模块只回答一个问题：「上游现在的内容，和我装的一样吗」──
 * 它**不升级**。升级仍然走既有的 `marketplace/fetch → preview → commit`
 * 三段，因为那条链路上的每道闸门（哈希钉死、域名变更提示、显式确认、
 * 覆盖请求授权、重启才换代码）都是必须保留的。给"升级"另开一条捷径，
 * 等于让最危险的操作用最少的确认。
 *
 * ── 为什么不比版本号 ──
 * 实测：`astudio` 本地清单 `1.0.0`，上游当前内容也声明 `1.0.0`，
 * 但两者 **1000 处字节不同**（上游多了 `EXTRA_CATALOG` 补位表）。
 * 社区包的版本号靠手改，不是发布流程的产物；`minimax` 那类走 npm 的
 * 才有真版本号。所以版本号只能当**展示信息**，判据必须是内容哈希 ——
 * 那也正是本仓库唯一的可信物（`runtime.sha256` 就是干这个的）。
 *
 * ── 为什么比整个闭包而不是只比入口 ──
 * 多文件包的依赖同样会被 `import` 进网关进程。只比入口会漏掉
 * "入口没改、helper.mjs 改了"这种最难发现的情况 —— 而它比入口变更是
 * **更严重的**信号（改了入口通常意味着有新功能，改一个从没被单独审过的
 * 依赖则可能只是顺手塞了东西）。
 *
 * ── 为什么还要报「本地被改过」──
 * 直接覆盖一个**人手改过**的插件，会把那处改动静默抹掉。
 * 这与"上游更新"是两件事，必须分开说：前者要人先决定要不要保留本地改动，
 * 后者只需要人决定要不要跟上游。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import { sha256Hex } from '@airouter/plugins';
import {
  deletePluginUpdateCheck, lastPluginUpdateCheckAt,
  listPluginUpdateChecks, savePluginUpdateCheck, type Database,
} from '@airouter/storage';
import { createPluginUpdateScheduler } from './plugin-update-scheduler';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertSafePluginDir,
  listInstalledIds,
  MANIFEST_FILENAME,
  runtimeRootOf,
} from './plugin-disk';
import {
  JSDELIVR_GH,
  JSDELIVR_NPM,
  NPM_META,
  PACKAGE_RE,
  VERSION_RE,
  idFromPackage,
} from './plugin-marketplace-routes';
import { MARKETPLACE_SNAPSHOT } from './plugin-marketplace-snapshot';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

/** 与安装端同一超时口径；检查失败就是"未知"，绝不当成"最新" */
const FETCH_TIMEOUT_MS = 8000;
/** 连点「检查更新」不该打一串上游请求 */
const CACHE_TTL_MS = 60_000;
/**
 * ── 上游请求一律串行，且带间隔与重试 ──
 *
 * 初版按插件并发（4 路）并让每个插件内部 `Promise.all` 取全部依赖。
 * 实测 7 个插件跑下来，**5 个报"取不到"**，而同一个 URL 用 curl 串行请求
 * 全是 200 —— 也就是 jsDelivr 对短时并发限流，而不是上游没有内容。
 *
 * 这个失败方向特别糟：`unknown` 会让人以为"我这些插件都没法检查"，
 * 而那正是最该看到结论的时候。检查更新是低频操作（人点一下），
 * 慢一两秒毫无代价，但假阴性会直接放弃一次更新。
 *
 * 所以：每次只发一个请求，间隔 `REQUEST_GAP_MS`，失败重试一次
 * （限流通常是瞬时的，隔一会儿就好）。
 */
const REQUEST_GAP_MS = 120;
const RETRY_DELAY_MS = 600;

export type UpdateVerdict =
  /** 上游哈希与本地清单逐文件一致 */
  | 'up_to_date'
  /** 至少一个文件的上游内容与清单不符 */
  | 'update_available'
  /** 本地文件被改过（磁盘字节与清单哈希不符）—— 覆盖会丢掉那些改动 */
  | 'local_modified'
  /** 无从判定：没有来源包名 / 上游取不到 / 清单不可读 */
  | 'unknown';

export interface UpdateFileDiff {
  name: string;
  /** 清单里的哈希（本地"应然"值） */
  installedSha256: string | null;
  /** 上游当前内容的哈希；取不到为 null */
  upstreamSha256: string | null;
  changed: boolean;
}

export interface PluginUpdateInfo {
  pluginId: string;
  verdict: UpdateVerdict;
  /** 请求过的上游包名；来源未知时为 null */
  package: string | null;
  /** 来源是怎么定下来的：清单里记的 / 从目录反查的 */
  packageSource: 'manifest' | 'catalog' | null;
  /** 展示用，不参与判定 */
  installedVersion: string | null;
  upstreamVersion: string | null;
  channel: 'npm' | 'github' | null;
  /** 逐文件差异：入口 `index.mjs` 在第一位 */
  files: UpdateFileDiff[];
  /** 给人看的一句话说明（含 unavailable 的原因） */
  message: string;
}

export interface UpdateRoutesOptions {
  pluginDir: string;
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
  /**
   * 有库才持久化结论并启动每日自动检查。
   * 不传时检查端点保持纯只读（老测试与极简 buildApp 的行为不变）。
   */
  database?: Database;
  /** 显式关掉自动调度（测试用）；有库时默认开启 */
  schedule?: boolean;
  /** 测试注入：不真联网 */
  fetchImpl?: typeof fetch;
  /**
   * 老插件的包名反查（D-62 之前装的清单里没有 `origin`）。
   *
   * 不传则用内置快照 —— 这不是权宜之计，而是**范围恰好吻合**：
   * 只有 D-62 之前安装的插件才缺 `origin`，而它们安装时目录来自
   * 内置快照或那时的 live 目录，两者覆盖的包名集合相同（44 条）。
   * 新装的插件一定带 `origin`，走不到这里。
   *
   * 反查用的是 `idFromPackage` **同一个函数**，所以是确定映射而不是猜。
   */
  resolvePackage?: (pluginId: string) => Promise<string | null>;
  enabled?: boolean;
  now?: () => number;
  /**
   * 请求间隔（毫秒）。**只给测试用**，默认 `REQUEST_GAP_MS`。
   *
   * 生产必须是正值：它是防限流的手段，不是可调优的性能参数。
   * 但测试里每个请求白等 120ms 会让一组用例从 1 秒变成 7 秒，
   * 而这种等待对"断言逻辑是否正确"毫无贡献。
   */
  requestGapMs?: number;
  /** 重试前的等待，同样只给测试用 */
  retryDelayMs?: number;
}

interface CachedCheck {
  at: number;
  info: PluginUpdateInfo;
}

/** 上游一个文件的结果 */
type UpstreamFile = { ok: true; sha256: string } | { ok: false; reason: string };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * 全局限流器：整个检查过程中**同一时刻只有一个上游请求在飞**。
 *
 * 用一条 promise 链当队列，而不是 `p-limit` 那类并发池 —— 这里要的是
 * "严格串行 + 固定间隔"，语义比"最多 N 个并发"更强。
 * 队列挂在模块级：两个并发的检查请求（人连点两下）会共享同一条队列，
 * 否则"串行"只对单次调用成立，两次调用叠起来照样打满。
 *
 * 间隔由调用方经 `enqueueUpstream` 的 `gapMs` 传入（生产常数、测试可置 0）。
 */
let upstreamQueue: Promise<void> = Promise.resolve();

function enqueueUpstream<T>(fn: () => Promise<T>, gapMs: number): Promise<T> {
  const run = upstreamQueue.then(async () => {
    const out = await fn();
    if (gapMs > 0) await sleep(gapMs);
    return out;
  });
  /** 队列本身不能因为某次失败而断掉 */
  upstreamQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  opts: { gapMs: number; retryDelayMs: number },
): Promise<Buffer | null> {
  const once = async (): Promise<Buffer | null> => {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length > 0 ? buf : null;
    } catch {
      return null;
    }
  };
  const first = await enqueueUpstream(once, opts.gapMs);
  if (first) return first;
  /**
   * 重试一次。限流与瞬时抖动是这条链路上最常见的失败，
   * 而它们几乎都能靠"隔一会儿再来"解决 —— 代价是一次等待，
   * 收益是把一次假阴性变成真结论。
   */
  if (opts.retryDelayMs > 0) await sleep(opts.retryDelayMs);
  return enqueueUpstream(once, opts.gapMs);
}

async function fetchText(
  fetchImpl: typeof fetch,
  url: string,
  opts: { gapMs: number; retryDelayMs: number },
): Promise<string | null> {
  const buf = await fetchBytes(fetchImpl, url, opts);
  return buf ? buf.toString('utf8') : null;
}

/** 读磁盘清单（不校验 schema —— 检查更新不该因为清单缺字段就罢工） */
interface DiskManifest {
  version: string | null;
  entrySha256: string | null;
  deps: Array<{ name: string; sha256: string }>;
  origin: { package: string; channel: 'npm' | 'github'; npmVersion: string | null } | null;
}

async function readDiskManifest(root: string, id: string): Promise<DiskManifest | null> {
  const safe = assertSafePluginDir(root, id);
  if (!safe.ok) return null;
  let raw: string;
  try {
    raw = await readFile(join(safe.dir, MANIFEST_FILENAME), 'utf8');
  } catch {
    return null;
  }
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  const rt = (m.runtime ?? {}) as Record<string, unknown>;
  const deps = Array.isArray(rt.files)
    ? (rt.files as unknown[])
        .map((f) => f as { name?: unknown; sha256?: unknown })
        .filter((f) => typeof f.name === 'string' && typeof f.sha256 === 'string')
        .map((f) => ({ name: f.name as string, sha256: f.sha256 as string }))
    : [];
  const o = (m.origin ?? null) as Record<string, unknown> | null;
  const origin = o && typeof o.package === 'string' && PACKAGE_RE.test(o.package)
    ? {
        package: o.package,
        channel: (o.channel === 'github' ? 'github' : 'npm') as 'npm' | 'github',
        npmVersion: typeof o.npmVersion === 'string' ? o.npmVersion : null,
      }
    : null;
  return {
    version: typeof m.version === 'string' ? m.version : null,
    entrySha256: typeof rt.sha256 === 'string' ? rt.sha256 : null,
    deps,
    origin,
  };
}

/**
 * 本地磁盘上的文件哈希是否与清单一致。
 *
 * 只查入口就够了：入口被改是最常见的手改（改个 baseURL、加条日志），
 * 而依赖被单独改的情况会由上游比对报出 `update_available`。
 * 为了这条判据去把 12 个依赖全读一遍不划算 —— 检查更新的成本不该
 * 接近安装本身。
 */
async function localEntryModified(root: string, id: string, expected: string | null): Promise<boolean> {
  if (!expected) return false;
  const safe = assertSafePluginDir(root, id);
  if (!safe.ok) return false;
  const target = join(safe.dir, 'index.mjs');
  try {
    const st = await stat(target);
    if (!st.isFile()) return true;
    const buf = await readFile(target);
    /** 清单里的哈希可能只写前 16 位（schema 允许），所以用前缀比对 */
    return !sha256Hex(buf).startsWith(expected.slice(0, expected.length >= 16 ? 64 : 16));
  } catch {
    return true;
  }
}

/**
 * 从内置快照反查包名（老插件用）。
 *
 * ── 为什么这一处反查不是"猜" ──
 * 目录里每条都带 `package`，而目录项的 `id` 是 `idFromPackage(package, providers)`
 * 算出来的 —— 这里用**同一个函数**在内存里建反查表。同一输入同一输出，
 * 所以是确定映射。
 *
 * ── 但同一 id 可能对应多个包 ──
 * `idFromPackage` 会剥掉 `opencode-` / `-auth` 前缀，理论上 `a-auth` 与
 * `b-auth` 剥完同名时就会撞。真出现时**放弃反查**（返回 null）而不是取第一条：
 * 猜错方向是"去比对另一个插件"，那比"无法判定"危险得多 ——
 * 前者会给出一个看起来确凿、实则无关的"有更新"。
 */
function catalogResolver(): (id: string) => string | null {
  const byId = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const e of MARKETPLACE_SNAPSHOT) {
    const id = idFromPackage(e.package, e.providers);
    if (byId.has(id) && byId.get(id) !== e.package) ambiguous.add(id);
    else byId.set(id, e.package);
  }
  return (id) => (ambiguous.has(id) ? null : byId.get(id) ?? null);
}

export function registerPluginUpdateRoutes(
  app: FastifyInstance,
  opts: UpdateRoutesOptions,
): void {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const root = runtimeRootOf(opts.pluginDir);
  const enabled = opts.enabled !== false;
  const cache = new Map<string, CachedCheck>();
  const fromSnapshot = catalogResolver();
  /** 网络节奏：生产用常量，测试可置 0 以免整组用例白等 */
  const netOpts = {
    gapMs: opts.requestGapMs ?? REQUEST_GAP_MS,
    retryDelayMs: opts.retryDelayMs ?? RETRY_DELAY_MS,
  };

  /**
   * 定位上游通道。
   *
   * 与 `marketplace/fetch` 保持**同样的先后顺序**：npm metadata
   * （能拿到真版本号）→ npm CDN → GitHub 目录。顺序不同会让"检查说最新、
   * 装下来却是另一份内容"，而这种不一致只有人肉比对哈希才会发现。
   */
  async function locateUpstream(
    pkg: string,
  ): Promise<{ base: string; channel: 'npm' | 'github'; version: string | null }> {
    const meta = await fetchText(fetchImpl, `${NPM_META}${encodeURIComponent(pkg)}/latest`, netOpts);
    let version: string | null = null;
    if (meta) {
      try {
        const v = (JSON.parse(meta) as { version?: unknown }).version;
        if (typeof v === 'string' && VERSION_RE.test(v)) version = v;
      } catch { /* 没版本号也能继续，只是走不带版本的 CDN 路径 */ }
    }
    const npmBase = `${JSDELIVR_NPM}${pkg}${version ? `@${version}` : ''}`;
    /** 探一次入口：npm 通道有内容就用它，否则退回 GitHub 目录 */
    const probe = await fetchBytes(fetchImpl, `${npmBase}/index.mjs`, netOpts);
    if (probe) return { base: npmBase, channel: 'npm', version };

    const bare = pkg.split('/').pop() ?? '';
    const dir = bare.replace(/^opencode-/, '').replace(/-auth$/, '');
    if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(dir)) {
      return { base: npmBase, channel: 'npm', version };
    }
    return { base: `${JSDELIVR_GH}${dir}`, channel: 'github', version };
  }

  async function upstreamFile(base: string, name: string): Promise<UpstreamFile> {
    const buf = await fetchBytes(fetchImpl, `${base}/${name}`, netOpts);
    if (!buf) return { ok: false, reason: `upstream_missing:${name}` };
    return { ok: true, sha256: sha256Hex(buf) };
  }

  /** 检查单个插件。任何"取不到"都落到 `unknown`，绝不乐观地报"最新" */
  async function checkOne(pluginId: string): Promise<PluginUpdateInfo> {
    const base: PluginUpdateInfo = {
      pluginId,
      verdict: 'unknown',
      package: null,
      packageSource: null,
      installedVersion: null,
      upstreamVersion: null,
      channel: null,
      files: [],
      message: '',
    };

    const manifest = await readDiskManifest(root, pluginId);
    if (!manifest) {
      return { ...base, message: '清单不可读（文件缺失或不是合法 JSON），无法检查' };
    }
    const withVersion = { ...base, installedVersion: manifest.version };

    /** ① 来源：优先用清单里记的，其次用市场目录反查（老插件没有 origin） */
    let pkg = manifest.origin?.package ?? null;
    let source: 'manifest' | 'catalog' | null = pkg ? 'manifest' : null;
    if (!pkg) {
      pkg = opts.resolvePackage
        ? await opts.resolvePackage(pluginId)
        : fromSnapshot(pluginId);
      if (pkg) source = 'catalog';
    }
    if (!pkg) {
      return {
        ...withVersion,
        message: '不是从插件市场安装的（清单里没有来源记录），没有可比对的上游',
      };
    }
    const withPkg = { ...withVersion, package: pkg, packageSource: source };

    /** ② 本地被改过先报 —— 它和"上游有更新"要分开决策 */
    if (await localEntryModified(root, pluginId, manifest.entrySha256)) {
      return {
        ...withPkg,
        verdict: 'local_modified',
        message: '本地入口文件与清单里的哈希不一致（被手工改过或被损坏）；'
          + '覆盖安装会丢掉这些改动',
      };
    }

    /** ③ 逐文件比对：入口 + 清单里声明的每个依赖 */
    if (!manifest.entrySha256) {
      return { ...withPkg, message: '清单里没有入口哈希（安装时未确认），无从比对' };
    }
    const targets = [
      { name: 'index.mjs', expected: manifest.entrySha256 },
      ...manifest.deps.map((d) => ({ name: d.name, expected: d.sha256 })),
    ];

    const up = await locateUpstream(pkg);
    /**
     * 逐文件**串行**取，不 `Promise.all`。
     *
     * 并发在这里没有收益（文件数最多 5 个，串行也就多几百毫秒），
     * 却会因为限流把"取到了"变成"取不到" —— 而后者会被判成 `unknown`。
     * 换句话说：并发换来的速度，代价是结论的正确性。
     */
    const results: Array<{ target: { name: string; expected: string }; got: UpstreamFile }> = [];
    for (const target of targets) {
      results.push({ target, got: await upstreamFile(up.base, target.name) });
    }

    const missing = results.filter((r) => !r.got.ok);
    if (missing.length > 0) {
      return {
        ...withPkg,
        channel: up.channel,
        upstreamVersion: up.version,
        files: results.map((r) => ({
          name: r.target.name,
          installedSha256: r.target.expected,
          upstreamSha256: r.got.ok ? r.got.sha256 : null,
          changed: false,
        })),
        message: `上游有文件取不到（${missing.map((r) => r.target.name).join('、')}），`
          + '无法判定是否有更新；这不等于"已是最新"',
      };
    }

    const diffs: UpdateFileDiff[] = results.map((r) => {
      const upstreamSha = r.got.ok ? r.got.sha256 : null;
      /**
       * 清单里的哈希可能只写前 16 位（schema 允许 `min(16)`）。
       * 用前缀比对而不是全等 —— 否则一份合法但简写的清单会被判成"永远有更新"，
       * 而每次都提示"有更新"就等于没有提示。
       */
      const len = r.target.expected.length >= 16 ? r.target.expected.length : 16;
      const changed = upstreamSha === null
        ? false
        : !upstreamSha.startsWith(r.target.expected.slice(0, Math.min(len, 64)));
      return {
        name: r.target.name,
        installedSha256: r.target.expected,
        upstreamSha256: upstreamSha,
        changed,
      };
    });

    const changedCount = diffs.filter((d) => d.changed).length;
    const verdict: UpdateVerdict = changedCount > 0 ? 'update_available' : 'up_to_date';
    return {
      ...withPkg,
      verdict,
      channel: up.channel,
      upstreamVersion: up.version,
      files: diffs,
      message: verdict === 'up_to_date'
        ? `${diffs.length} 个文件的哈希与上游一致`
        : `${changedCount} / ${diffs.length} 个文件与上游不同`
          + (up.version && manifest.origin?.npmVersion
            ? `（上游 npm ${manifest.origin.npmVersion} → ${up.version}）`
            : ''),
    };
  }

  /**
   * 逐个检查（**不并发**）。
   *
   * 原因见 `REQUEST_GAP_MS` 那段：并发会被上游限流，而限流的直接后果是
   * 把"有更新"报成"未知"。7 个插件的串行检查实测约 3 秒，
   * 相对"结论错了"这个代价可以忽略。
   */
  async function checkMany(ids: string[]): Promise<PluginUpdateInfo[]> {
    const out: PluginUpdateInfo[] = [];
    for (const id of ids) out.push(await checkOne(id));
    return out;
  }

  /**
   * 跑一轮检查并落库 —— 手动检查与每日调度共用这一条路。
   *
   * `unknown` 刻意不写库：上游临时取不到时保留上次的有效结论。
   * 否则一次网络抖动就会把「可升级」抹成「未知」，
   * 使用者据此以为没更新，正好放弃一次本该做的升级。
   */
  async function runUpdateCheck(ids?: string[]): Promise<PluginUpdateInfo[]> {
    const installed = await listInstalledIds(root);
    const results = await checkMany(ids ?? installed);
    const db = opts.database;
    if (db) {
      const at = new Date(now());
      for (const info of results) {
        if (info.verdict === 'unknown') continue;
        await savePluginUpdateCheck(db, {
          pluginId: info.pluginId,
          verdict: info.verdict,
          info: info as unknown as Record<string, unknown>,
          checkedAt: at,
        });
      }
    }
    return results;
  }

  /**
   * 最近一次检查的存档（只读、不联网）。
   *
   * 页面打开就能显示「可升级」，不必等人点检查按钮。
   * 读的时候做两件失效判定，避免拿旧结论骗人：
   *   · 插件已卸载 → 清掉残留行
   *   · 入口哈希变了（升级过 / 人手改过）→ 旧结论立即作废
   */
  app.get(`${P}/plugins/updates/status`, (req, reply) =>
    opts.guard(req, reply, async () => {
      const db = opts.database;
      if (!db) {
        return {
          checkedAt: null, total: 0, updatesAvailable: 0, results: [],
          message: '未装配存储，无法保存检查结论',
        };
      }
      const rows = await listPluginUpdateChecks(db);
      const installed = new Set(await listInstalledIds(root));
      const results: PluginUpdateInfo[] = [];
      let newest = 0;
      for (const row of rows) {
        const info = row.info as unknown as PluginUpdateInfo;
        if (!installed.has(row.pluginId) || info.pluginId !== row.pluginId) {
          await deletePluginUpdateCheck(db, row.pluginId);
          continue;
        }
        const manifest = await readDiskManifest(root, row.pluginId);
        const oldSha = info.files?.[0]?.installedSha256;
        if (manifest?.entrySha256 && oldSha
          && !manifest.entrySha256.startsWith(oldSha.slice(0, 16))) {
          await deletePluginUpdateCheck(db, row.pluginId);
          continue;
        }
        results.push(info);
        newest = Math.max(newest, row.checkedAt.getTime());
      }
      return {
        checkedAt: newest > 0 ? new Date(newest).toISOString() : null,
        total: results.length,
        updatesAvailable: results.filter((r) => r.verdict === 'update_available').length,
        results,
        message: '最近一次检查的存档；点「检查更新」会重新比对上游',
      };
    }),
  );

  /**
   * 检查更新（只读）。
   *
   * POST 而不是 GET：body 里要带 `ids`（可选），且这是一次**主动探测**，
   * 不该被浏览器/代理当成可缓存的幂等资源。它不写盘、不写库、不改授权。
   */
  app.post(`${P}/plugins/updates/check`, (req, reply) =>
    opts.guard(req, reply, async () => {
      if (!enabled) {
        return reply.code(403).send(errorBody(
          ERROR_CODES.FORBIDDEN,
          '在线插件市场已关闭，更新检查需要访问上游，因此一并停用',
          traceIdFor(req),
          { reason: 'marketplace_disabled' },
        ));
      }
      const body = (req.body ?? {}) as { ids?: unknown; refresh?: unknown };
      const force = body.refresh === true;

      const installed = await listInstalledIds(root);
      /** 只允许检查**已安装**的 id：否则这个端点会变成"探测任意包"的入口 */
      const requested = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === 'string' && installed.includes(v))
        : installed;
      const ids = [...new Set(requested)];

      const results: PluginUpdateInfo[] = [];
      const stale: string[] = [];
      for (const id of ids) {
        const hit = cache.get(id);
        if (!force && hit && now() - hit.at < CACHE_TTL_MS) {
          results.push(hit.info);
          continue;
        }
        stale.push(id);
      }
      if (stale.length > 0) {
        const fresh = await runUpdateCheck(stale);
        for (const info of fresh) {
          results.push(info);
          /** `unknown` 不进缓存：上游可能只是临时不可达，下次该重试 */
          if (info.verdict !== 'unknown') cache.set(info.pluginId, { at: now(), info });
        }
      }

      return {
        checkedAt: new Date(now()).toISOString(),
        total: results.length,
        updatesAvailable: results.filter((r) => r.verdict === 'update_available').length,
        results,
        message: '只在本地比对哈希，不上传任何内容；升级仍需你在插件页逐项确认',
      };
    }),
  );

  /** 有库且市场在线时启动每日检查；关停时 stop，不留定时器 */
  const db = opts.database;
  if (db && opts.schedule !== false && enabled) {
    const scheduler = createPluginUpdateScheduler({
      run: async () => { await runUpdateCheck(); },
      logger: app.log,
      lastCheckAt: () => lastPluginUpdateCheckAt(db),
    });
    app.addHook('onClose', () => { scheduler.stop(); });
    void scheduler.start();
  }
}
