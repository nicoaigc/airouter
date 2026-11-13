/**
 * 多文件插件包的安装协议（D-38）。
 *
 * ── 为什么要有这个文件 ──
 * D-36 的在线市场只装 `index.mjs` 一个文件。但真实社区包不是单文件：
 * `@magpie-community/opencode-minimax-auth` 的入口 import 了
 * `./connector-tools.mjs`、`./web-tools.mjs`、`./native.mjs`，
 * 而 `connector-tools.mjs` 又 `new URL("./matrix-tools.json", import.meta.url)`。
 * 只装入口的后果是 `import_failed: Cannot find module`，界面却说"安装成功"。
 *
 * 所以入口之外允许附一组**同目录**文件，但必须满足三条，缺一条就等于
 * 给「授权入口、偷偷替换依赖」留了旁路：
 *  ① 每个文件都钉 sha256（清单 `runtime.files`，加载前逐一复核）；
 *  ② 所有**实际会被 import 的**相对引用都必须在钉住的集合中（含传递闭包）；
 *  ③ 装不了的相对引用（`../`、子目录、非 .mjs/.json）必须报错而不是忽略。
 *
 * ── 为什么独立成文件 ──
 * `plugin-install-routes.ts` 已经贴着 800 行门禁，而市场下载端点要复用
 * 同一套上限、文件名规则与哈希算法。两处各写一份的下场是：市场按 A 规则
 * 下载、安装器按 B 规则校验，用户看到的就是"下载成功但装不上"。
 */
import {
  isSafeDependencyName,
  scanPluginSource,
  scanRelativeRefs,
  scanUnsupportedRelativeRefs,
  sha256Hex,
} from '@airouter/plugins';

/** 单个文件上限（与入口同口径：REQ-03） */
export const MAX_PLUGIN_FILE_BYTES = 1024 * 1024;
/** 依赖文件个数上限（与 contracts 的 `runtime.files` 的 `.max(12)` 同源） */
export const MAX_PACKAGE_FILES = 12;
/** 整个包（入口 + 全部依赖）解码后字节上限 */
export const MAX_PACKAGE_BYTES = 4 * 1024 * 1024;

/**
 * 依赖不得占用这两个名字。
 *
 * `extraFiles` 与入口、清单写在**同一个** staging 目录：若允许 `index.mjs`，
 * 后写的依赖会覆盖入口（哈希立刻对不上）；若允许 `manifest.json`，
 * 后写的依赖会直接替换整份清单 —— 那等于让请求体自己决定权限与 provider
 * 白名单。Windows 大小写不敏感，所以一律转小写再比。
 */
export const RESERVED_PACKAGE_FILENAMES: ReadonlySet<string> = new Set([
  'index.mjs',
  'manifest.json',
]);

const BASE64_RE = /^[A-Za-z0-9+/\r\n\t ]+={0,2}$/;

/** 解码后的一份依赖文件。sha256 恒为**服务端实测值** */
export interface PackageFile {
  name: string;
  content: string;
  bytes: number;
  sha256: string;
}

/** 给预检页看的摘要：不含内容，只有名字与哈希 */
export interface PackageFileFact {
  name: string;
  bytes: number;
  sha256: string;
}

export interface PackageFileIssue {
  status: number;
  reason: string;
  message: string;
  details?: Record<string, unknown>;
}

export type DecodedPackageFiles =
  | { ok: true; files: PackageFile[]; totalBytes: number }
  | { ok: false; issue: PackageFileIssue };

export interface DecodePackageOptions {
  /**
   * commit 阶段置 true：请求体必须回传预检页展示过的 sha256，
   * 服务端重算后比对。少了这一步，"预检看的是 A、提交的是 B" 这条
   * TOCTOU 对依赖文件就仍然敞开（入口那侧已经堵了）。
   */
  requireDeclaredSha256?: boolean;
}

/**
 * 解码并校验 `files` 数组。
 *
 * 与 `decodeUpload` 的条件顺序一致：先形状，再名字，再 base64，再体积，
 * 最后整体体积。名字校验放在解码之前，是因为一个 `../evil.mjs` 根本不该
 * 被解码进内存 —— 虽然落盘层还会再挡一次，但错误文案要指向真因。
 */
export function decodePackageFiles(
  raw: unknown,
  entryBytes: number,
  opts: DecodePackageOptions = {},
): DecodedPackageFiles {
  if (raw === undefined || raw === null) {
    /** 老的单文件协议：files 缺省就是空包，逐字兼容 */
    return { ok: true, files: [], totalBytes: entryBytes };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, issue: {
      status: 400, reason: 'install_bad_files',
      message: '`files` 必须是数组：`[{ name, contentBase64, sha256? }]`',
    } };
  }
  if (raw.length > MAX_PACKAGE_FILES) {
    return { ok: false, issue: {
      status: 400, reason: 'install_too_many_files',
      details: { count: raw.length, limit: MAX_PACKAGE_FILES },
      message: `依赖文件 ${raw.length} 个，超过 ${MAX_PACKAGE_FILES} 个上限；请精简插件包`,
    } };
  }

  const files: PackageFile[] = [];
  const seen = new Set<string>();
  let total = entryBytes;

  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_bad_files',
        message: '`files` 里每一项都必须是 `{ name, contentBase64 }` 对象',
      } };
    }
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name : '';
    if (name === '' || !isSafeDependencyName(name)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_bad_dependency_name',
        details: { name },
        message: `依赖文件名 "${name}" 不合法：只能是同目录下的裸 .mjs / .json 文件名`
          + '（小写字母/数字/点/下划线/连字符，不含路径）',
      } };
    }
    const lower = name.toLowerCase();
    if (RESERVED_PACKAGE_FILENAMES.has(lower)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_reserved_dependency',
        details: { name },
        message: `依赖文件名 "${name}" 是保留名：不能覆盖入口 index.mjs 或清单 manifest.json`,
      } };
    }
    if (seen.has(lower)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_duplicate_dependency',
        details: { name },
        message: `依赖文件 "${name}" 重复：同一份文件写两次会让后写的覆盖先写的，哈希必然对不上`,
      } };
    }
    seen.add(lower);

    if (typeof rec.contentBase64 !== 'string' || rec.contentBase64.trim() === '') {
      return { ok: false, issue: {
        status: 400, reason: 'install_empty_dependency',
        details: { name },
        message: `依赖文件 "${name}" 缺少 contentBase64（或文件是 0 字节）`,
      } };
    }
    const b64 = rec.contentBase64.trim();
    if (!BASE64_RE.test(b64)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_bad_dependency_base64',
        details: { name },
        message: `依赖文件 "${name}" 的 contentBase64 不是合法 base64`,
      } };
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0) {
      return { ok: false, issue: {
        status: 400, reason: 'install_empty_dependency',
        details: { name },
        message: `依赖文件 "${name}" 解码后是 0 字节`,
      } };
    }
    if (buf.length > MAX_PLUGIN_FILE_BYTES) {
      return { ok: false, issue: {
        status: 400, reason: 'install_dependency_too_large',
        details: { name, bytes: buf.length, limitBytes: MAX_PLUGIN_FILE_BYTES },
        message: `依赖文件 "${name}" ${(buf.length / 1024 / 1024).toFixed(2)} MB 超过单文件 1 MiB 上限`,
      } };
    }
    const content = buf.toString('utf8');
    /** 二进制伪装成源码：落盘写的是 content，哈希却算在 buf 上就会永久 mismatch */
    if (!Buffer.from(content, 'utf8').equals(buf)) {
      return { ok: false, issue: {
        status: 400, reason: 'install_dependency_not_text',
        details: { name },
        message: `依赖文件 "${name}" 不是合法 UTF-8 文本，拒绝安装`,
      } };
    }
    const sha256 = sha256Hex(buf);

    if (opts.requireDeclaredSha256) {
      const declared = typeof rec.sha256 === 'string' ? rec.sha256.trim().toLowerCase() : '';
      if (declared === '') {
        return { ok: false, issue: {
          status: 400, reason: 'install_dependency_hash_missing',
          details: { name, computed: sha256 },
          message: `缺少依赖文件 "${name}" 的 sha256 —— 必须回传预检时展示的哈希，服务端会重算比对`,
        } };
      }
      if (!sha256.startsWith(declared)) {
        return { ok: false, issue: {
          status: 400, reason: 'install_dependency_content_changed',
          details: { name, expected: declared, computed: sha256 },
          message: `依赖 "${name}" 内容已变化：预检时是 ${declared.slice(0, 16)}…，`
            + `本次提交的是 ${sha256.slice(0, 16)}…，未写入任何文件`,
        } };
      }
    }

    total += buf.length;
    if (total > MAX_PACKAGE_BYTES) {
      return { ok: false, issue: {
        status: 400, reason: 'install_package_too_large',
        details: { totalBytes: total, limitBytes: MAX_PACKAGE_BYTES },
        message: `整个插件包 ${(total / 1024 / 1024).toFixed(2)} MB 超过 4 MiB 上限，未写入任何文件`,
      } };
    }

    /** 统一小写：与 `scanRelativeRefs` 的输出、Windows 的大小写不敏感一致 */
    files.push({ name: lower, content, bytes: buf.length, sha256 });
  }

  /** 固定顺序：清单与响应不随请求体里 files 的排列而变，便于逐字节核对 */
  files.sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, files, totalBytes: total };
}

export function packageFileFacts(files: PackageFile[]): PackageFileFact[] {
  return files.map((f) => ({ name: f.name, bytes: f.bytes, sha256: f.sha256 }));
}

export interface DependencyClosure {
  /** 入口 + 依赖的传递闭包里实际会 import 的同目录文件（排序） */
  required: string[];
  /** 声明了但没人引用（不拒绝，但要在预检页如实说出来） */
  unreferenced: string[];
  /** 会被 import 却没声明 —— 必须拒绝，否则那份文件永远不会被钉哈希 */
  missing: string[];
  /** 本协议装不了的相对引用 —— 必须拒绝，不能悄悄忽略 */
  unsupported: string[];
  /**
   * 依赖文件里的出站域名（D-55）。
   *
   * 入口常常只是个壳，真正要连的 host 写在依赖里：`doubao-work` 的
   * `index.mjs` 里唯一的 URL 是占位 BASE `doubao-work.invalid`，
   * 而它实际驱动的 `www.doubao.com` 在 `doubao.mjs`。
   *
   * 只扫入口就把清单白名单填成占位域名，结果是**装完一个请求都发不出去** ——
   * 现象是"插件装好了、启用了、但什么都干不了"，报错却是出站域名不在白名单。
   * 使用者会去怀疑插件或网络，真因是安装侧漏扫了依赖。
   */
  hosts: string[];
}

/**
 * 求「所有会被 import 的同目录依赖」的传递闭包。
 *
 * 只扫入口是不够的：`native.mjs` 还会 import `./connector-tools.mjs`，
 * 而 `connector-tools.mjs` 又读 `./matrix-tools.json`。少任何一层，
 * 就会出现「清单钉了 A，A 却 import 了没钉的 B」。
 */
export function checkDependencyClosure(
  entrySource: string,
  files: PackageFile[],
): DependencyClosure {
  const byName = new Map(files.map((f) => [f.name.toLowerCase(), f.content]));
  const required = new Set<string>();
  const unsupported = new Set(scanUnsupportedRelativeRefs(entrySource));
  const queue = scanRelativeRefs(entrySource);

  /** 依赖文件里扫到的出站域名（入口的由调用方自己扫，这里只管依赖） */
  const hosts = new Set<string>();

  while (queue.length > 0) {
    const name = queue.shift()!;
    if (required.has(name)) continue;
    required.add(name);
    const body = byName.get(name);
    if (body === undefined) continue;
    for (const u of scanUnsupportedRelativeRefs(body)) unsupported.add(u);
    /** 每个依赖都要扫域名 —— 真实 host 往往只在这里出现 */
    for (const h of scanPluginSource(body).hosts) hosts.add(h);
    queue.push(...scanRelativeRefs(body));
  }

  const list = [...required].sort();
  return {
    required: list,
    unreferenced: [...byName.keys()].filter((n) => !required.has(n)).sort(),
    missing: list.filter((n) => !byName.has(n)),
    unsupported: [...unsupported].sort(),
    hosts: [...hosts].sort(),
  };
}
