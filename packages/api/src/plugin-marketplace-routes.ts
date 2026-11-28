/**
 * magpie 社区插件**在线市场**（D-36）。
 *
 * ── 这个端点只做两件事：列目录、取源码 ──
 * 落盘仍然走 `POST /plugins/install` 的两阶段 preview → commit。
 * 市场端点**绝不写磁盘、绝不写库、绝不 import 插件代码**：
 * 它把下载到的 `index.mjs` **以及入口引用的全部同目录依赖**原样以 base64
 * 交回前端，由前端再调一次 preview（静态扫描）与 commit（逐文件重算哈希 +
 * 重新推断 provider + 落盘）。每个依赖都带本次实测 sha256，
 * 于是 D-33/D-34 的四道闸门、覆盖撤销、TOCTOU 三件防护全部原样复用，
 * 不需要为"从网上装"另开一条安全等级更低的安装路径。
 *
 * ── 放开 D-11 之后，补上的四道新护栏 ──
 * ① **来源固定**：所有 URL 由本文件的常量前缀拼出，客户端只能传目录里
 *    出现过的 `package` 名。请求体里就算带 `url` 也直接忽略 —— 让客户端
 *    决定下载地址，等于把管理面变成一个任意 URL 的 SSRF 代理。
 * ② **包白名单**：只接 `@magpie-community/<合法字符>`，且必须是本次目录
 *    （live 或内置快照）里的条目；目录本身来自固定的两个 GitHub 端点。
 * ③ **体积与形状**：解码后字节数 ≤ 1 MiB、必须是合法 UTF-8 文本、必须能
 *    静态扫出 `XxxAuthPlugin` 命名导出。三条任一不过就不返回源码。
 * ④ **哈希如实**：返回完整 sha256 与来源 URL，预检页照常展示；commit 仍会
 *    重算。CDN 缓存与 npm 发布物之间若不一致，人看到的是本次实际下载的哈希。
 *
 * ── 为什么不做 tarball / npm integrity 校验 ──
 * 社区包的 `exports` 指向 `opencode2.mjs`（OpenCode 适配层，导出 `setup`），
 * 而 AIRouter 的契约要的是 `index.mjs` 里的 `XxxAuthPlugin`。装的是**包内
 * 入口文件的依赖闭包**，不是整个 npm 包，所以 `dist.integrity`（针对 tgz）
 * 在本场景下没有可比对物。供应链保证退到"固定源 + 固定文件集合 +
 * 每个文件都钉本次实测 sha256 + 使用者看过哈希/域名后显式同意"，
 * 与 D-30「同权限 + 知情同意」是同一套口径，不假装更强。
 *
 * D-38 前这里只装单文件，minimax 这类把工具函数拆进兄弟文件的包会在
 * import 阶段炸掉。现在按 `scanRelativeRefs` 求传递闭包（`native.mjs` 又引用
 * `connector-tools.mjs`，后者再读 `matrix-tools.json`），少一个文件就整包失败，
 * 绝不返回一份"看起来装得上"的残包。
 *
 * ── 目录不可用时不假装在线 ──
 * 两个固定端点都失败时回落到内置快照，并明确标 `source: 'snapshot'` +
 * `stale: true` + 抓取日期；界面必须显示"目录是离线副本"，而不是让人以为
 * 看到的是当前最新的 117 个插件。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  scanPluginSource,
  scanRelativeRefs,
  scanUnsupportedRelativeRefs,
  sha256Hex,
} from '@airouter/plugins';
import { assertSafePluginDir, listInstalledIds, runtimeRootOf } from './plugin-disk';
import {
  MARKETPLACE_SNAPSHOT,
  SNAPSHOT_CAPTURED_AT,
  type MarketplaceRawEntry,
} from './plugin-marketplace-snapshot';
import {
  MAX_PACKAGE_BYTES,
  MAX_PACKAGE_FILES,
  MAX_PLUGIN_FILE_BYTES,
} from './plugin-package';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

/** 目录源：jsDelivr 的 GitHub 镜像（本机实测 raw.githubusercontent.com 超时） */
export const REGISTRY_PRIMARY =
  'https://cdn.jsdelivr.net/gh/magpie-community/plugins@main/registry.json';
/** 备用目录源：GitHub contents API，返回 base64 */
const REGISTRY_FALLBACK =
  'https://api.github.com/repos/magpie-community/plugins/contents/registry.json?ref=main';
/**
 * 通道常量**导出**给 `plugin-update-routes.ts`（D-62）。
 *
 * 更新检查必须与安装走**同一条通道、同一套 URL 拼接**：两处各写一份前缀，
 * 某天改了一处就会出现"检查说最新、装下来的却是另一份内容"——
 * 而这种不一致只能靠人肉比对哈希才会发现。
 */
export const NPM_META = 'https://registry.npmjs.org/';
export const JSDELIVR_NPM = 'https://cdn.jsdelivr.net/npm/';
export const JSDELIVR_GH = 'https://cdn.jsdelivr.net/gh/magpie-community/plugins@main/packages/';

/** 包名白名单：只允许社区 scope，且字符集不能拼出路径片段 */
export const PACKAGE_RE = /^@magpie-community\/[a-z0-9][a-z0-9._-]{0,80}$/;
/** npm 版本号：来自外部响应，拼进 URL 前必须重新校验 */
export const VERSION_RE = /^[0-9][A-Za-z0-9.+-]{0,40}$/;
const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const FETCH_TIMEOUT_MS = 8000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 200;

export interface MarketplaceEntry extends MarketplaceRawEntry {
  /** 落盘目录名（从包名推导，仍要过 assertSafePluginDir） */
  id: string;
  installed: boolean;
}

export interface MarketplaceRoutesOptions {
  pluginDir: string;
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
  /** 测试注入：不真联网 */
  fetchImpl?: typeof fetch;
  /** 一键断网开关（部署时可关掉整个市场） */
  enabled?: boolean;
  now?: () => number;
}

type CatalogSource = 'live' | 'cache' | 'snapshot';

interface CatalogState {
  entries: MarketplaceRawEntry[];
  source: CatalogSource;
  fetchedAt: number | null;
  reason: string | null;
}

/** 把 registry.json 的任意 JSON 收敛成受控的目录条目（外部数据一律不可信） */
export function parseRegistry(text: string): MarketplaceRawEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (raw as { plugins?: unknown })?.plugins;
  if (!Array.isArray(list)) return [];
  const out: MarketplaceRawEntry[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (out.length >= MAX_ENTRIES) break;
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    /** 只列 provider 类：middleware / page / tools / agent 装进来必然加载失败 */
    if (p.kind !== undefined && p.kind !== 'provider') continue;
    const pkg = typeof p.package === 'string' ? p.package : '';
    if (!PACKAGE_RE.test(pkg) || seen.has(pkg)) continue;
    const name = typeof p.name === 'string' ? p.name.slice(0, 120) : pkg;
    const summary = p.summary && typeof p.summary === 'object'
      ? p.summary as Record<string, unknown>
      : {};
    const zh = typeof summary.zh === 'string' ? summary.zh.slice(0, 300) : '';
    const en = typeof summary.en === 'string' ? summary.en.slice(0, 300) : '';
    const providers = Array.isArray(p.providers)
      ? p.providers.filter((v): v is string => typeof v === 'string' && PROVIDER_RE.test(v)).slice(0, 8)
      : [];
    seen.add(pkg);
    out.push({
      package: pkg,
      name,
      summaryZh: zh || en,
      summaryEn: en || zh,
      providers,
      community: p.community === true,
    });
  }
  return out;
}

/**
 * 包名 → 落盘 id。
 *
 * 规则只需稳定、唯一、合法：id 只是目录名，`manifest.runtime.providers`
 * 才决定加载器去找哪个导出。所以 `opencode-copilot-auth` → `copilot`
 * 而它的 provider 叫 `github-copilot`，两者不同也不影响加载。
 */
export function idFromPackage(pkg: string, providers: string[] = []): string {
  const bare = pkg.split('/').pop() ?? '';
  let id = bare
    .replace(/^opencode-/, '')
    .replace(/^(agent|middleware|page|tools|gateway)-/, '')
    .replace(/-auth$/, '')
    .toLowerCase();
  if (!ID_RE.test(id) || id === 'runtime' || id === 'readme') {
    id = (providers.find((v) => ID_RE.test(v)) ?? '').toLowerCase();
  }
  return id;
}

/** 包名 → 社区仓库目录名（GitHub 备用下载通道用） */
function dirFromPackage(pkg: string): string | null {
  const bare = pkg.split('/').pop() ?? '';
  const d = bare.replace(/^opencode-/, '').replace(/-auth$/, '');
  return /^[a-z0-9][a-z0-9._-]{0,80}$/.test(d) ? d : null;
}

function badRequest(reply: FastifyReply, req: FastifyRequest, message: string, reason: string): unknown {
  return reply.code(400).send(errorBody(
    ERROR_CODES.INVALID_REQUEST, message, traceIdFor(req), { reason },
  ));
}

/** 带超时的只读请求；失败一律返回 null，由调用方决定回落还是报错 */
async function getText(fetchImpl: typeof fetch, url: string): Promise<string | null> {
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: 'application/json, text/plain, */*' },
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

async function getBytes(fetchImpl: typeof fetch, url: string): Promise<Buffer | null> {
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
}

/** 返回给前端的依赖文件：可直接作为 preview / commit 的 `files` 元素 */
export interface MarketplacePackageFile {
  name: string;
  contentBase64: string;
  bytes: number;
  /** 本次实际下载内容的 sha256；commit 会重算比对 */
  sha256: string;
}

type ClosureResult =
  | {
      ok: true;
      files: MarketplacePackageFile[];
      /**
       * 依赖文件里扫到的出站域名（D-55）。
       *
       * 入口文件常常只是个壳：`doubao-work` 的 `index.mjs` 里唯一的 URL 是
       * `https://doubao-work.invalid`（占位 BASE），真正要连的
       * `https://www.doubao.com` 写在依赖 `doubao.mjs` 里。
       *
       * 只看入口就把清单的 `allowedOutboundHosts` 填成占位域名，
       * 结果是**装完一个请求都发不出去**，而报错会是"出站域名不在白名单"——
       * 使用者会去怀疑插件或网络，真因是安装时漏扫了依赖。
       */
      hosts: string[];
    }
  | { ok: false; status: number; reason: string; message: string };

/**
 * 下载入口的**相对依赖传递闭包**。
 *
 * `baseOf(name)` 只能由本函数之外用固定前缀拼出（npm 或 GitHub 通道），
 * 文件名则来自 `scanRelativeRefs` 的严格白名单 —— 依赖名不可能带上路径，
 * 所以这里不会产生一条由插件源码决定的任意 URL。
 *
 * 任一依赖下载失败就整包失败：返回一份缺文件的包，等于让使用者在
 * 预检页看到"全部正常"，启用时才发现 import 找不到模块。
 */
async function downloadClosure(
  fetchImpl: typeof fetch,
  baseOf: (name: string) => string,
  entryBuf: Buffer,
  entrySource: string,
): Promise<ClosureResult> {
  const files: MarketplacePackageFile[] = [];
  const seen = new Set<string>();
  /** 依赖文件里出现的出站域名，与入口的合并后一起进清单（D-55） */
  const depHosts = new Set<string>();
  const unsupported = new Set(scanUnsupportedRelativeRefs(entrySource));
  const pending = scanRelativeRefs(entrySource);
  let total = entryBuf.length;

  while (pending.length > 0) {
    const name = pending.shift()!;
    if (seen.has(name)) continue;
    if (files.length >= MAX_PACKAGE_FILES) {
      return {
        ok: false, status: 400, reason: 'marketplace_too_many_files',
        message: `依赖文件超过 ${MAX_PACKAGE_FILES} 个上限，未返回任何文件`,
      };
    }
    seen.add(name);
    const buf = await getBytes(fetchImpl, baseOf(name));
    if (!buf) {
      return {
        ok: false, status: 502, reason: 'marketplace_dependency_failed',
        message: `依赖文件 ${name} 下载失败（固定源未返回内容）；为避免装出残包，本次未返回任何文件`,
      };
    }
    if (buf.length > MAX_PLUGIN_FILE_BYTES) {
      return {
        ok: false, status: 400, reason: 'marketplace_dependency_too_large',
        message: `依赖文件 ${name} 超过单文件 1 MiB 上限，未返回任何文件`,
      };
    }
    total += buf.length;
    if (total > MAX_PACKAGE_BYTES) {
      return {
        ok: false, status: 400, reason: 'marketplace_package_too_large',
        message: `整个插件包超过 4 MiB 上限，未返回任何文件`,
      };
    }
    const text = buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buf)) {
      return {
        ok: false, status: 400, reason: 'marketplace_dependency_not_text',
        message: `依赖文件 ${name} 不是合法 UTF-8 文本，未返回任何文件`,
      };
    }
    for (const u of scanUnsupportedRelativeRefs(text)) unsupported.add(u);
    for (const h of scanPluginSource(text).hosts) depHosts.add(h);
    pending.push(...scanRelativeRefs(text));
    files.push({
      name,
      contentBase64: buf.toString('base64'),
      bytes: buf.length,
      sha256: sha256Hex(buf),
    });
  }

  if (unsupported.size > 0) {
    return {
      ok: false, status: 400, reason: 'marketplace_unsupported_dependency',
      message: `这个包引用了本协议无法安装的相对路径（${[...unsupported].sort().join(', ')}）`
        + '；只允许同目录下的裸 .mjs / .json 文件',
    };
  }

  files.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, files, hosts: [...depHosts].sort() };
}

/** 拉目录：主源 → 备用源（base64）→ 调用方回落缓存/快照 */
async function fetchCatalog(fetchImpl: typeof fetch): Promise<{ entries: MarketplaceRawEntry[]; reason: string | null }> {
  const primary = await getText(fetchImpl, REGISTRY_PRIMARY);
  if (primary) {
    const parsed = parseRegistry(primary);
    if (parsed.length > 0) return { entries: parsed, reason: null };
  }
  const fallback = await getText(fetchImpl, REGISTRY_FALLBACK);
  if (fallback) {
    try {
      const gh = JSON.parse(fallback) as { content?: string; encoding?: string };
      if (gh.encoding === 'base64' && typeof gh.content === 'string') {
        const text = Buffer.from(gh.content.replace(/\s/g, ''), 'base64').toString('utf8');
        const parsed = parseRegistry(text);
        if (parsed.length > 0) return { entries: parsed, reason: null };
      }
    } catch { /* 落到 reason */ }
  }
  return { entries: [], reason: 'marketplace_unreachable' };
}

export function registerPluginMarketplaceRoutes(
  app: FastifyInstance,
  opts: MarketplaceRoutesOptions,
): void {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const root = runtimeRootOf(opts.pluginDir);
  const enabled = opts.enabled !== false;

  /** 每个 app 一份缓存：模块级全局会让测试互相污染，也会让两个实例共用一个 TTL */
  let state: CatalogState = { entries: [], source: 'snapshot', fetchedAt: null, reason: null };

  async function catalog(force: boolean): Promise<CatalogState> {
    /**
     * 关掉市场 = **只断下载**，不是把页面变空白。
     * 此时仍给内置快照，让使用者能看清"有哪些插件、我装过哪些"，
     * 只是点安装会拿到 403。把目录也藏起来会让人以为功能坏了。
     */
    if (!enabled) {
      return {
        entries: MARKETPLACE_SNAPSHOT,
        source: 'snapshot',
        fetchedAt: null,
        reason: 'marketplace_disabled',
      };
    }
    const fresh = state.source === 'live' && state.fetchedAt !== null
      && now() - state.fetchedAt < CACHE_TTL_MS;
    if (!force && fresh) return { ...state, source: 'cache' };
    const got = await fetchCatalog(fetchImpl);
    if (got.entries.length > 0) {
      state = { entries: got.entries, source: 'live', fetchedAt: now(), reason: null };
      return state;
    }
    /** 拉失败时保留上次成功的 live 结果，但标 stale —— 不静默换成旧数据 */
    if (state.source === 'live' || state.fetchedAt !== null) {
      return { ...state, source: 'cache', reason: got.reason };
    }
    return { entries: MARKETPLACE_SNAPSHOT, source: 'snapshot', fetchedAt: null, reason: got.reason };
  }

  /**
   * 目录列表（只读，GET）。
   * `refresh=1` 强制重拉；不可达时返回内置快照并如实标注来源与日期。
   */
  app.get(`${P}/plugins/marketplace`, (req, reply) =>
    guardWrap(req, reply, async () => {
      const query = (req.query ?? {}) as { refresh?: string };
      const force = query.refresh === '1';
      const c = await catalog(force);
      const installed = new Set(await listInstalledIds(root));
      const entries: MarketplaceEntry[] = c.entries.map((e) => ({
        ...e,
        id: idFromPackage(e.package, e.providers),
        installed: installed.has(idFromPackage(e.package, e.providers)),
      }));
      return {
        enabled,
        available: entries.length > 0,
        source: c.source,
        stale: c.source !== 'live',
        snapshotDate: c.source === 'snapshot' ? SNAPSHOT_CAPTURED_AT : null,
        fetchedAt: c.fetchedAt === null ? null : new Date(c.fetchedAt).toISOString(),
        ...(c.reason ? { reason: c.reason } : {}),
        total: entries.length,
        entries,
        message: !enabled
          ? '在线插件市场已关闭：这里显示内置目录供查阅，下载端点不可用'
          : c.source === 'snapshot'
            ? '目录源不可达，当前显示的是内置离线副本；仍可继续安装（代码会实时下载并预检）'
            : '目录来自 magpie 社区仓库；安装前仍需逐项预检哈希、provider 与出站域名',
      };
    }),
  );

  /**
   * 取源码（只读，不落盘）。
   *
   * 返回体与 preview 的上传体同构（`{ filename, contentBase64 }`），
   * 前端拿到后直接调用既有 preview → review → commit 流程。
   */
  app.post(`${P}/plugins/marketplace/fetch`, (req, reply) =>
    guardWrap(req, reply, async () => {
      if (!enabled) {
        return reply.code(403).send(errorBody(
          ERROR_CODES.FORBIDDEN,
          '在线插件市场已被关闭（AIROUTER_PLUGIN_MARKETPLACE=off）',
          traceIdFor(req),
          { reason: 'marketplace_disabled' },
        ));
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      /** 只认 package 名。任何 url / baseURL / host 字段一律忽略。 */
      const pkg = typeof body.package === 'string' ? body.package.trim() : '';
      if (!PACKAGE_RE.test(pkg)) {
        return badRequest(reply, req,
          '`package` 必须是 @magpie-community/ 下的合法包名；不接受 URL 或任意地址',
          'marketplace_bad_package');
      }
      const c = await catalog(false);
      const entry = c.entries.find((e) => e.package === pkg);
      if (!entry) {
        return badRequest(reply, req,
          `目录里没有这个包（${pkg}）—— 只允许安装当前列表中出现的插件`,
          'marketplace_unknown_package');
      }
      const id = idFromPackage(pkg, entry.providers);
      if (!assertSafePluginDir(root, id).ok) {
        return badRequest(reply, req,
          `包名推导出的 id "${id}" 不合法，拒绝下载`, 'marketplace_bad_id');
      }

      /** 版本号只从 npm metadata 取，且必须重新校验字符集才拼进 URL */
      let version: string | null = null;
      const meta = await getText(fetchImpl, `${NPM_META}${encodeURIComponent(pkg)}/latest`);
      if (meta) {
        try {
          const v = (JSON.parse(meta) as { version?: unknown }).version;
          if (typeof v === 'string' && VERSION_RE.test(v)) version = v;
        } catch { /* 无版本也能装，走不带版本的 CDN 路径 */ }
      }

      const npmBase = `${JSDELIVR_NPM}${pkg}${version ? `@${version}` : ''}`;
      let buf = await getBytes(fetchImpl, `${npmBase}/index.mjs`);
      let channel: 'npm' | 'github' = 'npm';
      let base = npmBase;

      /** 部分社区包未发布到 npm（autoclaw 就是），改从固定仓库目录取同一份 index.mjs */
      if (!buf) {
        const dir = dirFromPackage(pkg);
        if (!dir) {
          return reply.code(502).send(errorBody(
            ERROR_CODES.INTERNAL_ERROR,
            '插件源码下载失败：npm 与社区仓库两条固定通道都不可用',
            traceIdFor(req),
            { reason: 'marketplace_download_failed', package: pkg },
          ));
        }
        base = `${JSDELIVR_GH}${dir}`;
        channel = 'github';
        buf = await getBytes(fetchImpl, `${base}/index.mjs`);
      }
      /** 入口与全部依赖都从**同一条通道、同一个包版本**取，避免混搭出怪包 */
      const url = `${base}/index.mjs`;
      if (!buf) {
        return reply.code(502).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR,
          `插件源码下载失败（${pkg}）：两条固定通道都未返回内容，未落盘任何文件`,
          traceIdFor(req),
          { reason: 'marketplace_download_failed', package: pkg, channel },
        ));
      }
      if (buf.length > MAX_PLUGIN_FILE_BYTES) {
        return badRequest(reply, req,
          `插件源码 ${(buf.length / 1024).toFixed(0)} KB 超过 1 MiB 上限，不做截断，未落盘任何文件`,
          'marketplace_too_large');
      }
      const source = buf.toString('utf8');
      /** 二进制文件伪装成 .mjs：UTF-8 往返不一致说明它不是源码 */
      if (!Buffer.from(source, 'utf8').equals(buf)) {
        return badRequest(reply, req,
          '下载到的内容不是合法 UTF-8 文本，拒绝安装', 'marketplace_not_text');
      }
      const facts = scanPluginSource(source);
      if (facts.providers.length === 0) {
        /**
         * ── 报错要分清"不能加载"与"推不出名字"（D-55）──
         *
         * 原先这里只有一句话："源码里没有 XxxAuthPlugin 命名导出"。
         * 但加载器判据是 `mod['default']` 优先，与命名无关 ——
         * 于是 doubao-work 这类 `export default async function XxxProvider()`
         * 的包（运行时完全可用）被这句话劝退，而文案把使用者引向
         * "这个包不兼容"，与真因"市场端判据比加载器窄"毫无关系。
         *
         * 现在分三种：
         *   · 有 default 函数但推不出 provider → 真的是"名字要人手填"，
         *     属于可修，文案指向怎么修
         *   · 既无 default 也无 AuthPlugin 命名导出 → 确实不兼容
         *   · 其它 → 列出扫到的导出名，供人工判断
         */
        const saw = facts.exportedNames.slice(0, 6).join(', ') || '无导出';
        if (facts.hasDefaultExport) {
          return badRequest(reply, req,
            '这个包有 `export default` 函数（运行时可以加载），但没能从源码里读出它注册的 '
            + `provider id（扫到 ${saw}）。请在预检页手工填一个 provider，或确认插件里写了 `
            + '`auth: { provider: "..." }`。未落盘任何文件',
            'marketplace_provider_unknown');
        }
        return badRequest(reply, req,
          `这个包不满足 AIRouter 的运行时契约：既没有 \`export default\` 函数，`
          + `也没有 XxxAuthPlugin 命名导出（扫到 ${saw}）。未落盘任何文件`,
          'marketplace_incompatible');
      }

      const closure = await downloadClosure(
        fetchImpl,
        (name) => `${base}/${name}`,
        buf,
        source,
      );
      if (!closure.ok) {
        return reply.code(closure.status).send(errorBody(
          closure.status >= 500 ? ERROR_CODES.INTERNAL_ERROR : ERROR_CODES.INVALID_REQUEST,
          closure.message,
          traceIdFor(req),
          { reason: closure.reason, package: pkg, channel },
        ));
      }

      return {
        package: pkg,
        id,
        filename: `${id}.mjs`,
        version: version ?? 'unversioned',
        contentBase64: buf.toString('base64'),
        bytes: facts.bytes,
        sha256: facts.sha256,
        /** 入口之外的同目录依赖闭包，每个都带本次实测 sha256 */
        files: closure.files,
        providers: facts.providers,
        /**
         * 入口 + **全部依赖**的出站域名（D-55）。
         *
         * 只看入口会漏掉真正要连的 host：doubao-work 的入口里只有
         * 占位 BASE `doubao-work.invalid`，`www.doubao.com` 在 doubao.mjs。
         * 漏了它，清单白名单就是错的，装完请求一律被出站守卫拦掉，
         * 而现象是"插件装好了但什么都干不了"。
         */
        hosts: [...new Set([...facts.hosts, ...closure.hosts])].sort(),
        exportedNames: facts.exportedNames,
        warnings: facts.warnings,
        provenance: {
          channel,
          url,
          files: closure.files.map((f) => `${base}/${f.name}`),
          integrity: 'sha256 (本次下载内容，逐文件)',
        },
        /** 前端必须继续走 preview → 勾选 → commit；这里什么都没写 */
        requiresPreview: true as const,
        message: `已下载 ${pkg} 的 index.mjs（${facts.bytes} B）`
          + (closure.files.length > 0 ? ` 及其 ${closure.files.length} 个依赖文件` : '')
          + '，尚未落盘。请核对预检页的哈希、provider 与出站域名后再确认安装',
      };
    }),
  );

  /** guard 需要包住异步异常；单独抽一层是为了不在每个路由里重复 req/reply 形参 */
  function guardWrap<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    run: () => Promise<T>,
  ): Promise<T | void> {
    return opts.guard(req, reply, run);
  }
}
