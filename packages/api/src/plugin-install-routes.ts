/**
 * 插件界面安装 / 卸载（REQ-01 ~ REQ-22）。
 *
 * ── 为什么单独一个文件，而不是塞进 plugin-routes.ts ──
 * 那个文件已经贴着 800 行门禁，且"安装"与"启用/停用/登录"是**不同的关注点**：
 * 安装关心磁盘与哈希，启用关心授权与账户。混在一起会让"改安装要连带读一遍
 * 登录逻辑"，而这类耦合正是 NFR-12 想避免的。
 *
 * ── 两阶段，且服务端无状态（REQ-01 / Q-6）──
 * `preview` 只接 base64 文本、只做静态扫描，**不碰磁盘**（有 mtime 断言守）；
 * `commit` 收同一份 base64 再算一遍。没有临时上传目录，就少一个可写路径的
 * 攻击面 —— 代价是前端要持有这份内容再传一次，本机传输无感。
 *
 * ── commit 必须做三件事，不能只对哈希（E3）──
 * ① 重算 sha256 与请求声明值比对：拦"用户改了本地文件再传"。
 * ② **重新做 provider / 域名推断**：信任 preview 回传的 `providers` 等于让
 *    客户端决定清单内容，而清单决定闸门④的白名单。所以这里从 `providersSource`
 *    如实回报本次写的是推断值还是人工值。
 * ③ 以 commit 请求的 `id` **重新校验并重算 `exists`**：preview 允许改 id
 *    （REQ-04），缓存的 `exists` 会指到另一个目录上 —— 于是"以为在覆盖 A，
 *    实际新建了 B"，或者更糟：覆盖了一个没打算动的插件。
 * 三件都做，TOCTOU 窗口才收敛到"同一份 base64 在两次提交之间被替换"，
 * 而那份内容无论如何都会被重算哈希，因此充分。
 *
 * ── 文案铁律（PRD §3.2）──
 * 任何 `message` 都不许出现「安装成功」「已生效」「点击即可使用」。
 * 装完只是落盘：D-38 起由「启用」就地 `import()` 代码，不必重启服务；
 * 但**覆盖安装**时旧 ESM 已驻留内存，Node 卸不掉，那一支仍必须如实说要重启。
 *
 * ── 多文件包（D-38）──
 * `files` 是入口之外的一组同目录依赖，每个都钉 sha256 写进清单。
 * 只钉入口是不够的：`import "./helper.mjs"` 会在运行时把 helper 拉进进程，
 * 而它从没在预检页上出现过。所以这里还要算**传递闭包**，缺一个依赖就拒绝
 * 落盘，而不是装出一个 import 阶段才炸的残包。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  buildRuntimeManifest,
  pluginProviderType,
  scanPluginSource,
  type LoginSessionManager,
  type PluginSourceFacts,
  type RuntimePluginRegistry,
} from '@airouter/plugins';
import { changeSupplierStatus, listSuppliers } from '@airouter/admin';
import {
  clearPluginCredential,
  countAccountBindings,
  deletePluginRegistry,
  listPluginCredentials,
  listPluginRegistry,
  recordOperation,
  upsertPluginRegistry,
  type Database,
} from '@airouter/storage';
import {
  assertSafePluginDir,
  ENTRY_FILENAME,
  readExistingManifest,
  removePluginDir,
  runtimeRootOf,
  writeStaged,
} from './plugin-disk';
import {
  checkDependencyClosure,
  decodePackageFiles,
  MAX_PLUGIN_FILE_BYTES,
  packageFileFacts,
  type PackageFileIssue,
} from './plugin-package';
import { traceIdFor } from './trace';

const P = '/api/v1/admin';

/**
 * 单文件上限 **1 MiB**（REQ-03）。
 *
 * 这是**解码后字节数**上的硬约束，不是全局 bodyLimit（64 MiB 不动，D-28）。
 * 一个 1 MiB 的单文件 ESM 已远超真实插件（实测 AutoClaw 109 KB），
 * 所以超限不做截断 —— 截断后的代码永不会等于源文件哈希，加载必然
 * `sha256_mismatch`，那才是真正查不出来的坑。
 */
export const MAX_PLUGIN_BYTES = MAX_PLUGIN_FILE_BYTES;

const BASE64_RE = /^[A-Za-z0-9+/\r\n\t ]+={0,2}$/;

export interface PluginInstallRoutesOptions {
  database: Database;
  /** 插件根目录（通常是 `plugins/`）；`runtime/` 子目录才是落盘位置 */
  pluginDir: string;
  runtimeRegistry: RuntimePluginRegistry;
  loginSessions: LoginSessionManager;
  /** 统一错误包装器，由 `plugin-routes.ts` 传入（保 traceId 口径一致） */
  guard: <T>(req: FastifyRequest, reply: FastifyReply, run: () => Promise<T>) => Promise<T | void>;
}

/** base64 上传体的解码结果 */
type Decoded =
  | { ok: true; filename: string; source: string; bytes: number }
  | { ok: false; status: number; message: string; reason: string; details?: Record<string, unknown> };

/**
 * 解码并校验上传体。
 *
 * 条件顺序有意：先"字段缺失"，再扩展名（最贴近使用者的真实意图），
 * 再 base64 合法性（否则 `Buffer.from` 会静默丢掉非法字符，解出一个
 * "看起来短了一截"的源码，于是哈希对不上却查不到原因），最后才是体积。
 *
 * ── 尾随空白必须先剥掉再判 `=` 的位置（GAP-05）──
 * `BASE64_RE` 要求 `=` 紧贴串尾。于是同一份协议出现了一个荒唐的分歧：
 * 源文件长度 %3==0（无 padding）时尾随 CRLF/空格**全部接受**，
 * 而 %3!=0（有 padding）时**全部拒绝** —— 接受与否取决于源文件字节数。
 * 浏览器（`readAsDataURL`）不会撞上，但 MIME 风格（76 列 CRLF 折行）的
 * 外部脚本会，而且报的还是「不是合法的 base64，不要传文件路径或文本内容」
 * —— 使用者传的正是 base64，这句话把人引到完全错误的方向。
 */
function decodeUpload(raw: unknown): Decoded {
  const body = (raw ?? {}) as { filename?: unknown; contentBase64?: unknown };
  const filename = typeof body.filename === 'string' ? body.filename.trim() : '';
  const rawBase64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';

  if (filename === '') {
    return {
      ok: false, status: 400, reason: 'install_empty',
      message: '缺少 `filename` —— 上传体必须是 JSON `{ filename, contentBase64 }`',
    };
  }
  /**
   * ── 字段缺失与"文件是空的"必须分开（GAP-06）──
   *
   * 使用者选了一个 0 字节文件时，前端自然传 `contentBase64: ''`。
   * 若与"根本没传这个字段"共用一句「缺少 filename 或 contentBase64」，
   * 文案就把人指向"我是不是漏传了参数"，而他其实只是选了个空文件。
   * 两者 reason 相同（`install_empty`，调用方分支不受影响），
   * 但 message 必须各自指向真因。
   */
  if (typeof body.contentBase64 !== 'string') {
    return {
      ok: false, status: 400, reason: 'install_empty',
      message: '缺少 `contentBase64` —— 上传体必须是 JSON `{ filename, contentBase64 }`',
    };
  }
  const contentBase64 = rawBase64.trim();
  if (contentBase64 === '') {
    return {
      ok: false, status: 400, reason: 'install_empty',
      message: `文件 "${filename}" 是 0 字节，没有可安装的内容`,
    };
  }
  if (!filename.toLowerCase().endsWith('.mjs')) {
    return {
      ok: false, status: 400, reason: 'install_not_mjs',
      message: `插件入口必须是 .mjs（magpie 插件），收到的是 "${filename}"。`
        + '同目录依赖请放进 files 数组；不接受 URL，也不接受含 node_modules 的包',
    };
  }
  if (!BASE64_RE.test(contentBase64)) {
    return {
      ok: false, status: 400, reason: 'install_empty',
      message: 'contentBase64 不是合法的 base64 —— 请用 JSON 传原始文件字节的 base64，不要传文件路径或文本内容',
    };
  }

  const buf = Buffer.from(contentBase64, 'base64');
  if (buf.length === 0) {
    return {
      ok: false, status: 400, reason: 'install_empty',
      message: `文件 "${filename}" 解码后是 0 字节，没有可安装的内容`,
    };
  }
  if (buf.length > MAX_PLUGIN_BYTES) {
    return {
      ok: false, status: 400, reason: 'install_too_large',
      details: { bytes: buf.length, limitBytes: MAX_PLUGIN_BYTES },
      message: `文件 ${(buf.length / 1024 / 1024).toFixed(2)} MB 超过 1 MiB 上限，不做截断，请自行精简`,
    };
  }

  return { ok: true, filename, source: buf.toString('utf8'), bytes: buf.length };
}

/** 文件名去扩展名作为默认 id（REQ-04） */
function idFromFilename(filename: string): string {
  const base = filename.replace(/\.mjs$/i, '');
  return base.trim().toLowerCase();
}

/** 域名差异（REQ-18）：域名变化比哈希变化更该被人看一眼 */
function diffHosts(oldHosts: string[], newHosts: string[]): { added: string[]; removed: string[] } {
  const o = new Set(oldHosts);
  const n = new Set(newHosts);
  return {
    added: [...n].filter((h) => !o.has(h)).sort(),
    removed: [...o].filter((h) => !n.has(h)).sort(),
  };
}

/**
 * 单个 provider id 的字符集与长度约束（GAP-07）。
 *
 * ── 为什么与插件 id 不同一套正则 ──
 * provider 会被加载器拼成 `{Camel}AuthPlugin`（`autoclaw-cn` → `AutoclawCnAuthPlugin`），
 * 所以它的字母表必须能被这套驼峰规则**无损往返**。大写字母会让往返不唯一
 * （`Autoclaw` 与 `autoclaw` 拼出同一个导出名），故只允许小写。
 *
 * 上限 64：真实 provider 都在 20 字符内（最长实测 `github-copilot`），
 * 留 3 倍余量。没有上限的话，一个 200 字符的串会被忠实地写进清单、
 * 写进 `accounts.plugin_provider`，然后在加载时才以"没有对应导出"报错 ——
 * 那条因果链太长了。
 */
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 人工填的 provider：逗号分隔也认，去空去重，并做字符/长度校验 */
function normalizeProviders(input: unknown): {
  providers: string[];
  invalid: string[];
} {
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string' ? input.split(',') : [];
  const providers: string[] = [];
  const invalid: string[] = [];
  for (const item of list) {
    const v = String(item ?? '').trim();
    if (v === '') continue;
    if (!PROVIDER_ID_RE.test(v)) {
      if (!invalid.includes(v)) invalid.push(v);
      continue;
    }
    if (!providers.includes(v)) providers.push(v);
  }
  return { providers, invalid };
}

/** 依赖文件的统一错误出口（preview / commit 共用同一套文案与 reason） */
function filesError(
  reply: FastifyReply,
  req: FastifyRequest,
  issue: PackageFileIssue,
): unknown {
  return reply.code(issue.status).send(errorBody(
    ERROR_CODES.INVALID_REQUEST,
    issue.message,
    traceIdFor(req),
    { reason: issue.reason, ...(issue.details ?? {}) },
  ));
}

export function registerPluginInstallRoutes(
  app: FastifyInstance,
  opts: PluginInstallRoutesOptions,
): void {
  const { database: db, runtimeRegistry, loginSessions, guard } = opts;
  /** 落盘根：`<pluginDir>/runtime` —— 与 `loadRuntimePluginsFromDir` 读的位置必须同一个 */
  const root = runtimeRootOf(opts.pluginDir);

  /**
   * 阶段一 · 预检（REQ-01：**不落盘**）。
   *
   * 返回的每一条都是"人需要看它才能做决定"的事实：字节数、完整哈希、
   * provider、出站域名、CDN 排除项、以及覆盖时的新旧对比。
   */
  app.post(`${P}/plugins/install/preview`, (req, reply) =>
    guard(req, reply, async () => {
      const decoded = decodeUpload(req.body);
      if (!decoded.ok) {
        return reply.code(decoded.status).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          decoded.message,
          traceIdFor(req),
          { reason: decoded.reason, ...(decoded.details ?? {}) },
        ));
      }

      const facts = scanPluginSource(decoded.source);
      const id = idFromFilename(decoded.filename);
      const idCheck = assertSafePluginDir(root, id);
      const existing = await readExistingManifest(root, id);

      /**
       * 依赖文件在预检阶段就**完整解码 + 重算哈希**（不落盘）。
       * 预览页必须把每个依赖的名字、字节数、sha256 摆出来让人看过，
       * 否则"同权限执行"的知情同意只覆盖了入口那一个文件。
       */
      const decodedFiles = decodePackageFiles(
        (req.body as Record<string, unknown> | null)?.files,
        decoded.bytes,
      );
      if (!decodedFiles.ok) return filesError(reply, req, decodedFiles.issue);
      const closure = checkDependencyClosure(decoded.source, decodedFiles.files);

      /**
       * id 非法时**不返回 400**，而是如实给出 `canCommit: false` + `blockReason`。
       *
       * REQ-04 明确要求"允许用户在预览页改 id，改动后重新校验" —— 用 400
       * 挡在预检门口，使用者连改 id 的界面都看不到，只能回去改文件名重传。
       * 真正的拦截点在 commit（那里 id 是请求参数，改不了）。
       */
      const blockReasons: string[] = [];
      if (!idCheck.ok) blockReasons.push(idCheck.reason);
      if (facts.providers.length === 0) blockReasons.push('install_no_provider');
      if (closure.unsupported.length > 0) blockReasons.push('install_unsupported_dependency');
      if (closure.missing.length > 0) blockReasons.push('install_missing_dependency');

      const corrupted = existing !== null && 'corrupted' in existing;
      const exists = existing !== null;
      const oldHosts = existing && !('corrupted' in existing) ? existing.hosts : [];
      const oldProviders = existing && !('corrupted' in existing) ? existing.providers : [];
      /**
       * 入口 + **依赖**的出站域名（D-55）。
       *
       * 入口常常只是个壳：`doubao-work` 的 `index.mjs` 只有占位 BASE
       * `doubao-work.invalid`，真正要连的 `www.doubao.com` 在 `doubao.mjs`。
       * 只取 `facts.hosts` 会把白名单填成占位域名，装完请求一律被出站守卫拦掉 ——
       * 现象是"装好了、启用了、但什么都干不了"，而报错是域名不在白名单。
       */
      const hosts = [...new Set([...facts.hosts, ...closure.hosts])].sort();
      const diff = diffHosts(oldHosts, hosts);

      return {
        id,
        idValid: idCheck.ok,
        filename: decoded.filename,
        bytes: facts.bytes,
        sha256: facts.sha256,
        providers: facts.providers,
        hosts,
        cdnHosts: facts.cdnHosts,
        exportedNames: facts.exportedNames,
        warnings: facts.warnings,
        /** 多文件包：预检页要逐个展示的依赖摘要（含服务端实测 sha256） */
        files: packageFileFacts(decodedFiles.files),
        dependencyFiles: closure.required,
        missingDependencies: closure.missing,
        unsupportedDependencies: closure.unsupported,
        unreferencedDependencies: closure.unreferenced,
        exists,
        /** 目录在、清单坏了：允许以覆盖方式修复（REQ-22），故仍可 commit */
        existingCorrupted: corrupted,
        existingSha256: existing && !('corrupted' in existing) ? existing.sha256 : null,
        existingHosts: oldHosts,
        existingProviders: oldProviders,
        existingVersion: existing && !('corrupted' in existing) ? existing.version : null,
        hostsAdded: diff.added,
        hostsRemoved: diff.removed,
        canCommit: blockReasons.length === 0,
        ...(blockReasons.length > 0 ? { blockReason: blockReasons[0] } : {}),
        blockReasons,
      };
    }),
  );

  /**
   * 阶段二 · 落盘 + 写库（REQ-08 / REQ-22 / E2 / E3）。
   */
  app.post(`${P}/plugins/install`, (req, reply) =>
    guard(req, reply, async () => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const decoded = decodeUpload(req.body);
      if (!decoded.ok) {
        return reply.code(decoded.status).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          decoded.message,
          traceIdFor(req),
          { reason: decoded.reason, ...(decoded.details ?? {}) },
        ));
      }

      /**
       * 依赖文件：commit 阶段要求回传预检页展示过的 sha256，并逐文件重算比对。
       * 之后再做传递闭包检查 —— 少了这个，客户端可以只提交部分依赖，
       * 让入口去 import 一份从未被钉住、也没被任何人审过的文件。
       */
      const decodedFiles = decodePackageFiles(body.files, decoded.bytes, {
        requireDeclaredSha256: true,
      });
      if (!decodedFiles.ok) return filesError(reply, req, decodedFiles.issue);
      const closure = checkDependencyClosure(decoded.source, decodedFiles.files);
      if (closure.missing.length > 0) {
        return filesError(reply, req, {
          status: 400,
          reason: 'install_missing_dependency',
          details: { missing: closure.missing, declared: decodedFiles.files.map((f) => f.name) },
          message: `入口或依赖引用了未提供的同目录文件（${closure.missing.join(', ')}）—— `
            + '只装入口会在 import 阶段直接失败，未写入任何文件',
        });
      }
      if (closure.unsupported.length > 0) {
        return filesError(reply, req, {
          status: 400,
          reason: 'install_unsupported_dependency',
          details: { unsupported: closure.unsupported },
          message: `存在本协议无法安装的相对引用（${closure.unsupported.join(', ')}）—— `
            + '只允许同目录下的裸 .mjs / .json 文件，未写入任何文件',
        });
      }

      /* ── ③ id 以 commit 请求为准重新校验（preview 允许改 id，缓存会指错目标）── */
      const id = typeof body.id === 'string' && body.id.trim() !== ''
        ? body.id.trim()
        : idFromFilename(decoded.filename);
      const idCheck = assertSafePluginDir(root, id);
      if (!idCheck.ok) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          idCheck.reason === 'install_reserved_id'
            ? `插件 id "${id}" 是保留名（runtime / readme），换一个`
            : `插件 id "${id}" 不合法：只允许小写字母/数字/点/下划线/连字符，且不能以符号开头`,
          traceIdFor(req),
          { reason: idCheck.reason, id },
        ));
      }

      /* ── ① 重算哈希并与声明值比对（绝不信任 preview 结果）── */
      const facts = scanPluginSource(decoded.source);
      const declared = typeof body.sha256 === 'string' ? body.sha256.trim().toLowerCase() : '';
      if (declared === '') {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '缺少 `sha256` —— 必须回传预检时算出的哈希，服务端会重新计算并比对',
          traceIdFor(req),
          { reason: 'install_content_changed', computed: facts.sha256 },
        ));
      }
      if (!facts.sha256.startsWith(declared)) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `内容已变化：预检时是 ${declared.slice(0, 16)}…，本次提交的内容是 ${facts.sha256.slice(0, 16)}…，未写入任何文件`,
          traceIdFor(req),
          { reason: 'install_content_changed', expected: declared, computed: facts.sha256 },
        ));
      }

      /* ── ② 重新推断 provider / 域名，并回报来源 ── */
      const manual = normalizeProviders(body.providers);
      /**
       * 人工填的 provider 里有非法项时**直接拒绝**，不做"过滤掉非法的、留下合法的"。
       *
       * 静默丢弃的后果：使用者填了 `autoclaw-cn, auto claw`，界面成功装上一个
       * 只有 `autoclaw-cn` 的插件，而那个人以为两个都生效了 —— 直到登录时
       * 发现某个通道永远没有登录方式，报错说"这个 provider 不支持登录"，
       * 与"你那个 provider 名字有空格"毫无关系。
       */
      if (manual.invalid.length > 0) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `provider 不合法：${manual.invalid.map((v) => JSON.stringify(v)).join('、')} —— `
            + '只允许小写字母/数字/点/下划线/连字符，1~64 字符，且不能以符号开头'
            + '（它会被加载器拼成 `{Camel}AuthPlugin` 去找导出，大写会让往返不唯一）',
          traceIdFor(req),
          { reason: 'install_bad_provider', invalid: manual.invalid },
        ));
      }
      const providers = manual.providers.length > 0 ? manual.providers : facts.providers;
      const providersSource: 'inferred' | 'manual' = manual.providers.length > 0 ? 'manual' : 'inferred';
      if (providers.length === 0) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '未找到 `XxxAuthPlugin` 形式的导出，这不是一个 magpie 插件，或导出名不符合惯例 —— '
            + '请在预检页手工填写 provider 后重试',
          traceIdFor(req),
          {
            reason: 'install_no_provider',
            exportedNames: facts.exportedNames,
            declaredProviderIds: facts.declaredProviderIds,
          },
        ));
      }

      /* ── exists 重算（preview 的 exists 是另一个 id 的结论）── */
      const existing = await readExistingManifest(root, id);
      const exists = existing !== null;
      const overwrite = body.overwrite === true;
      if (exists && !overwrite) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `插件 "${id}" 已存在，覆盖安装等于撤销此前的执行授权，必须显式带上 \`overwrite: true\``,
          traceIdFor(req),
          {
            reason: 'install_exists_requires_overwrite',
            existingSha256: existing && !('corrupted' in existing) ? existing.sha256 : null,
          },
        ));
      }

      const version = typeof body.version === 'string' && body.version.trim() !== ''
        ? body.version.trim().slice(0, 64)
        : '1.0.0';

      /**
       * 清单里 `providers` / 白名单域名都取**本次重算**的结果，绝不取 preview 回传值。
       * 那份值可以被人改（客户端持有 base64 也就能改 JSON），而清单决定闸门④的白名单。
       */
      /**
       * ── 白名单必须用"入口 + 依赖"的合并结果（D-55）──
       *
       * 只覆盖 `providers` 而漏掉 `hosts`，清单里的
       * `allowedOutboundHosts` 就还是只有入口的占位域名
       * （doubao-work 是 `doubao-work.invalid`），
       * 而它真正要连的 `www.doubao.com` 在依赖里。
       *
       * 这一处特别容易漏：preview 和 commit 的**响应体**都已经用合并后的
       * hosts 了（界面上看起来完全正确），只有落盘的清单不是 —— 于是
       * "装好了、启用了、界面显示白名单包含 doubao.com、但请求全被拦"。
       */
      const mergedHosts = [...new Set([...facts.hosts, ...closure.hosts])].sort();
      const manifestFacts: PluginSourceFacts = { ...facts, providers, hosts: mergedHosts };
      const manifest = buildRuntimeManifest({
        id,
        version,
        facts: manifestFacts,
        bytes: facts.bytes,
        /** 每个依赖的 sha256 都是本次请求体解码后的实测值，不取客户端声明 */
        files: decodedFiles.files.map((f) => ({ name: f.name, sha256: f.sha256 })),
      });
      const manifestJson = JSON.stringify(
        /**
         * 原始文件名只作为**追溯信息**随清单落盘，绝不参与路径（REQ-06）。
         * 清单 schema 会把它当未知字段剥掉，因此不影响校验，也不会漂进权限判定。
         */
        { ...manifest, originalFilename: decoded.filename },
        null,
        2,
      ) + '\n';

      /* ── 落盘：入口 + 依赖 + 清单同处临时目录 → 一次 rename，避免半装窗口 ── */
      try {
        await writeStaged(
          root,
          id,
          decoded.source,
          manifestJson,
          decodedFiles.files.map((f) => ({ name: f.name, content: f.content })),
        );
      } catch (err) {
        req.log.error({ error: (err as Error).message }, '[plugins] install write failed');
        return reply.code(500).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR,
          `写入 plugins/runtime/${id}/ 失败：${(err as Error).message}。磁盘未留下半装文件`,
          traceIdFor(req),
          { reason: 'install_write_failed', id },
        ));
      }

      /**
       * ── 写库：失败必须回滚已落盘目录（REQ-22）──
       * 不回滚会留下"文件在、库没有"的半装状态：界面列表里看不到它
       * （列表读注册表），而磁盘上多了一份可执行代码等着某个路径把它加载起来。
       */
      try {
        await upsertPluginRegistry(db, {
          pluginId: id,
          version,
          permissions: manifest.permissions as unknown as Record<string, unknown>,
          /** 覆盖 = 撤销授权（REQ-08）：强制 false、enabled_at 置 null */
          enabled: false,
          fingerprint: facts.sha256.slice(0, 16),
          enabledAt: null,
        });
      } catch (err) {
        req.log.error({ error: (err as Error).message }, '[plugins] registry write failed');
        let rolledBack = true;
        try {
          await removePluginDir(root, id);
        } catch (rmErr) {
          rolledBack = false;
          req.log.error(
            { error: (rmErr as Error).message, id },
            '[plugins] rollback failed — 磁盘上留下了没有库记录的插件目录',
          );
        }
        return reply.code(500).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR,
          rolledBack
            ? `数据库写入失败，已回滚落盘文件（plugins/runtime/${id}/ 已删除）：${(err as Error).message}`
            : `数据库写入失败，且回滚落盘文件也失败：请手工删除 plugins/runtime/${id}/`,
          traceIdFor(req),
          { reason: 'install_registry_write_failed', id, rolledBack },
        ));
      }

      /**
       * ── E2 / §8-2：旧代码不得继续被选路 ──
       *
       * `plugin_registry.enabled=false` 只影响**下次启动**的加载决策，
       * 不会让内存里的实例失效。若此时账户仍是 active，旧代码会继续拿旧 token
       * 投递新请求，而界面显示"授权已撤销" —— 那是谎报。
       * 所以覆盖（或任何一次"库里已没有授权"的安装）都顺带停用账户，
       * 让状态停在「已停止 · 代码驻留」而不是「已启用 · 待重启」。
       */
      const providerType = pluginProviderType(id);
      const acc = (await listSuppliers(db)).find((s) => s.providerType === providerType) ?? null;
      let accountDisabled = false;
      if (acc) {
        await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
        accountDisabled = true;
      }

      const entry = runtimeRegistry.get(id);
      const codeStillLoaded = Boolean(entry?.plugin);

      await recordOperation(db, {
        action: 'plugin.install',
        target: `plugin:${id}`,
        result: 'ok',
      });

      return {
        id,
        sha256: facts.sha256,
        bytes: facts.bytes,
        originalFilename: decoded.filename,
        version,
        /** 本次一并落盘并钉哈希的依赖文件 */
        files: packageFileFacts(decodedFiles.files),
        /**
         * 装完尚未启用 —— 但 D-38 起「启用」会就地加载代码，
         * 所以这里的 true 只表示"此刻代码还不在进程里"，不是"必须重启服务"。
         * 覆盖安装（codeStillLoaded=true）才是真正只能靠重启换代码的一支。
         */
        requiresRestart: true as const,
        /**
         * ── `nextAction` 为什么仍然是 `'enable'` ──
         *
         * 曾经它指向一个 404：列表的运行时条目只来自启动时扫出的注册表，
         * 刚装的插件不在里面，于是"commit 说去启用 → 点启用说没这个插件"。
         *
         * 修法不是把 `nextAction` 改成"去重启"（那会让使用者多重启一次，
         * 而授权其实可以立刻记下），而是**让 enable 真的能用**：
         * 列表补上"磁盘有、注册表无"的条目，enable 从磁盘清单现补 entry
         * 再走授权流程（见 `plugin-routes.ts` 里那段）。
         *
         * D-38 后这两个字段的含义：
         *   · 现在就出现在列表里，现在就能启用（授权立刻记进库）
         *   · 启用会由热加载器就地 `import()`，无需重启
         *   · 只有覆盖安装时旧 ESM 驻留内存，才真的需要重启
         */
        nextAction: 'enable' as const,
        overwritten: overwrite && exists,
        /** 覆盖等于撤销此前的执行授权（REQ-08） */
        revoked: overwrite && exists,
        /** 旧版代码仍在内存里 —— 重启后才是新代码 */
        codeStillLoaded,
        accountDisabled,
        providers,
        providersSource,
        /* 入口 + 依赖的域名（D-55），与预检页展示的必须是同一份 */
        hosts: [...new Set([...facts.hosts, ...closure.hosts])].sort(),
        message: overwrite && exists
          ? `已安装 ${id}。覆盖安装撤销了此前的执行授权；内存中仍是旧版代码，必须重启服务才能换成新代码`
          : `已安装 ${id}。现在就可以在列表里启用：启用会就地加载代码，无需重启服务`,
      };
    }),
  );

  /**
   * 卸载（REQ-13 / REQ-14 / E1）。
   *
   * ── 顺序有意：先删目录，成功后再动库 ──
   * 目录删不掉（EACCES / 被占用）就直接 500 且**库保持原样**。
   * 反过来先删库再删目录，会出现"库里没有、目录还在"的状态：那份代码
   * 不会再被任何一次启动加载（它不在 registry 里），但文件确实躺在那里，
   * 而界面已经宣称卸载完成 —— 使用者再也不会去检查。
   */
  app.delete<{ Params: { id: string } }>(`${P}/plugins/:id`, (req, reply) =>
    guard(req, reply, async () => {
      const pluginId = req.params.id;

      /**
       * ── E4：这里**尤其**要过路径校验 ──
       * 这是唯一做递归删除的入口，也是唯一能毁数据的入口。
       * 正则 + `resolve` 后比对父目录，两道都要（理由见 plugin-disk.ts）。
       */
      const safe = assertSafePluginDir(root, pluginId);
      if (!safe.ok) {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          `插件 id "${pluginId}" 不合法，拒绝执行删除`,
          traceIdFor(req),
          { reason: safe.reason },
        ));
      }

      const entry = runtimeRegistry.get(pluginId);
      const acc = (await listSuppliers(db)).find(
        (s) => s.providerType === pluginProviderType(pluginId),
      ) ?? null;
      const credentials = await listPluginCredentials(db, pluginId);
      const bindingsBefore = acc ? await countAccountBindings(db, acc.accountPk) : 0;

      /**
       * `codeStillLoaded` 必须在删目录**之前**取：删完之后 entry 还在
       * （E1 刻意保留），但语义上真正要回答的是"此刻代码是否还在进程里"。
       */
      const codeStillLoaded = Boolean(entry?.plugin);

      let removed = false;
      try {
        removed = await removePluginDir(root, pluginId);
      } catch (err) {
        req.log.error({ error: (err as Error).message, id: pluginId }, '[plugins] uninstall dir failed');
        return reply.code(500).send(errorBody(
          ERROR_CODES.INTERNAL_ERROR,
          `删除 plugins/runtime/${pluginId}/ 失败：${(err as Error).message}。数据库未改动，可修正后重试`,
          traceIdFor(req),
          { reason: 'uninstall_dir_failed', id: pluginId },
        ));
      }

      /* 什么都没有 —— 既无目录、无账户、无凭据、无 entry、也无库行，才是真的 404 */
      const registryRow = (await listPluginRegistry(db)).find((r) => r.pluginId === pluginId);
      if (!removed && !acc && credentials.length === 0 && !entry && !registryRow) {
        return reply.code(404).send(errorBody(
          ERROR_CODES.NOT_FOUND,
          `插件 "${pluginId}" 不存在（目录、账户、库记录都没有）`,
          traceIdFor(req),
        ));
      }

      let accountDisabled = false;
      if (acc) {
        await changeSupplierStatus(db, acc.accountPk, { status: 'disabled' });
        accountDisabled = true;
      }

      /**
       * ── Q-3：凭据全部删除，不保留 ──
       * 插件代码没了就无法续期，留着的 token 是纯风险面、零用途。
       * 代价是重装后要重新登录 —— 这一条必须写在确认文案里（REQ-15）。
       */
      let credentialsCleared = 0;
      for (const c of credentials) {
        credentialsCleared += await clearPluginCredential(db, pluginId, c.provider);
      }

      /* ── Q-2：删行而不是留 enabled=false ── */
      await deletePluginRegistry(db, pluginId);

      await recordOperation(db, {
        action: 'plugin.uninstall',
        target: `plugin:${pluginId}`,
        result: 'ok',
      });

      /**
       * ── E1：entry 保留，只打标记 ──
       * REQ-14 要求列表里**不消失**（消失会让人以为彻底清掉了）。
       * 代价是插件实例与闭包（含 token 引用）继续驻留到下次重启 ——
       * 这是"如实告知"的代价，用 `codeResident` 显式说出来。
       */
      runtimeRegistry.markUninstalled(pluginId);

      /**
       * 清掉挂起登录会话：否则用户刚好在那一刻完成浏览器授权，
       * 凭据会被写回一个已卸载的插件名下（表现为"卸载了却出现登录成功的账号"）。
       */
      const sessionsDiscarded = loginSessions.discardByPlugin(pluginId);

      const bindingsAfter = acc ? await countAccountBindings(db, acc.accountPk) : 0;

      return {
        id: pluginId,
        removed,
        accountDisabled,
        credentialsCleared,
        /** REQ-13：绑定行数前后必须不变（账户保留，绑定就还在） */
        bindingsKept: bindingsAfter,
        bindingsUnchanged: bindingsBefore === bindingsAfter,
        codeStillLoaded,
        requiresRestart: true as const,
        sessionsDiscarded,
        message: codeStillLoaded
          ? `已卸载 ${pluginId}：目录已删除、账户已停用、凭据已清除。代码仍在内存中，重启后才彻底撤销执行权限`
          : `已卸载 ${pluginId}：目录已删除、账户已停用、凭据已清除、别名绑定保留`,
      };
    }),
  );
}

/** 落盘文件名（与 `plugin-disk.ts` 同源，避免清单里写出别的名字） */
export { ENTRY_FILENAME };
