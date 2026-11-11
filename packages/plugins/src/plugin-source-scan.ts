/**
 * 运行时插件的静态扫描（D-33 的实现从 `scripts/` 下沉到这里）。
 *
 * ── 为什么这段逻辑必须待在包里，而不是留给脚本 ──
 * 界面安装（`POST /plugins/install/preview`）与 CLI 安装器必须得到**同一份**
 * 推断结果。各写一份的后果不是"多写几十行"，而是两处慢慢漂移：CLI 认出
 * 两个 provider、界面只认出一个，于是同一份文件在两条入口装出来的清单不一样，
 * 而"清单不一样"意味着落盘哈希一致但 provider 不同 —— 表现为"装了但登录不了"，
 * 排查会一路查到插件代码上去。
 *
 * ── 唯一入口吃的是**文本**，不是模块引用 ──
 * `scanPluginSource(source: string)` 的入参与出参都是纯值类型，本文件内
 * 不存在 `import()` / `require()` / `eval`。这不是靠注释保证的，是类型层面的：
 * 想执行插件就得先拿到模块对象，而这里没有任何参数能接受模块对象。
 * 为什么这么较真 —— "为了安装先执行"等于把运行时四道闸门里的①③直接绕过去了
 * （详见 runtime.ts 头注释）：文件还没被审、哈希还没钉死，代码已经在进程里跑完一遍。
 *
 * `scanPluginFile` 是本文件里唯一碰 fs 的函数（只 `readFile`，不执行）。
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { PluginManifest } from '@airouter/contracts';

/** 纯数据事实。**不含任何可执行引用**（无函数、无 module、无 class） */
export interface PluginSourceFacts {
  /** 源码的 UTF-8 字节数（不是字符数：中文注释会让两者差很多） */
  bytes: number;
  /** 十六进制全长 sha256（与运行时闸门②用的 `fileSha256` 同源） */
  sha256: string;
  /** 导出名反推；为空时退到 `providerId` 字面量 */
  providers: string[];
  /** 出站域名（已排除回环 + CDN） */
  hosts: string[];
  /** 被排除的 CDN 域名，供展示 */
  cdnHosts: string[];
  exportedNames: string[];
  /** 静态扫描到的 `providerId` 字面量，供交叉核对 */
  declaredProviderIds: string[];
  warnings: string[];
}

/** 本机地址不算"出站" —— 插件起本地 OAuth 回环服务是正常行为 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]']);

/**
 * 已知的第三方 CDN。**不是白名单**，只是提示：
 * 这些域名出现在清单里会让使用者以为"插件要连它们"，
 * 而实际上多半只是加载一个前端 SDK（AutoClaw 的滑块就来自 alicdn）。
 */
const CDN_HINTS = new Set(['o.alicdn.com', 'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com']);

/**
 * 插件 id 的白名单正则。
 *
 * 注意它**不是**路径安全的保证：`..` 本身能通过这个正则（`.` 在字母表里）。
 * 结构性保证在落盘/删除侧的 `assertSafePluginDir`（`resolve` 后比对父目录），
 * 两道都留 —— 只靠正则的话，将来放宽字母表（比如允许大写以外的字符）就破了；
 * 只靠 resolve 比对的话，一个明显不该接受的名字会一路走到文件系统才被拒。
 */
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * 保留 id。
 *
 * `runtime` 是运行时插件的父目录名 —— 允许它做插件 id 会把插件目录写到
 * `plugins/runtime/runtime/`，或者在某些路径拼接顺序下直接覆盖父目录。
 * `readme` 是 `plugins/README.md` 的名字，同名目录会让人以为是文档目录。
 */
export const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set(['runtime', 'readme']);

export type IdCheck =
  | { ok: true }
  | { ok: false; reason: 'bad_id' | 'reserved_id' };

/**
 * 校验插件 id。
 *
 * 先查保留名再查正则：`README` 这两个条件都不满足（大写），但使用者写的
 * 就是那个文档名，报 `reserved_id` 才指向真因；报 `bad_id` 会让人去改成
 * `readme2` 试一次，然后再撞一次。
 */
export function assertPluginId(id: string): IdCheck {
  if (typeof id !== 'string' || id === '') return { ok: false, reason: 'bad_id' };
  if (RESERVED_PLUGIN_IDS.has(id.toLowerCase())) return { ok: false, reason: 'reserved_id' };
  if (!PLUGIN_ID_RE.test(id)) return { ok: false, reason: 'bad_id' };
  if (id === '.' || id === '..') return { ok: false, reason: 'bad_id' };
  return { ok: true };
}

/**
 * 命名导出 → provider id。
 *
 * 与运行时加载器的 `pickPluginExports` **互为逆运算**：加载器把
 * `autoclaw-cn` 拼成 `AutoclawCnAuthPlugin`，这里再拆回去。
 * 两边必须一致，否则"装的时候叫 A、加载时叫 B"，表现为加载成功但登录不了。
 *
 * 已验证：`AutoclawCnAuthPlugin` → `autoclaw-cn`、
 * `GithubCopilotAuthPlugin` → `github-copilot`、`WorkbuddyAiAuthPlugin` → `workbuddy-ai`。
 */
export function providerIdFromExportName(name: string): string | null {
  if (!/AuthPlugin$/.test(name)) return null;
  const core = name.slice(0, -'AuthPlugin'.length);
  if (core === '') return null;
  /**
   * 连续大写要整体保留再切分：`GithubCopilot` → `github-copilot`，
   * 而 `ZaiGLM` 这类（少见）会被切成 `zai-glm`，不会变成 `zai-g-l-m`。
   * 规则：只在「小写/数字 后面跟大写」处断开，且不在连续大写中间断。
   */
  const kebab = core
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
  return kebab || null;
}

/** sha256（十六进制全长）。空 Buffer 也能算，故不做长度校验 */
export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * 静态扫描插件源码：只读文本，不 import、不 eval。
 *
 * 哈希算在 `Buffer.from(source, 'utf8')` 上而不是字符串上 —— 落盘写入的正是
 * 这份字节，清单里钉的也必须是同一份。算字符串的隐式编码会让"界面上传的文件"
 * 与"磁盘上的文件"在含 BOM / CRLF 时有细微差异，而差异只表现为闸门②的
 * `sha256_mismatch`，看着像文件拷坏了。
 */
export function scanPluginSource(source: string): PluginSourceFacts {
  const buf = Buffer.from(source, 'utf8');
  const sha256 = sha256Hex(buf);
  const warnings: string[] = [];

  /* ── 导出名 ── */
  const exportedNames: string[] = [];
  const exportRe = /^\s*export\s+(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of source.matchAll(exportRe)) {
    if (m[1] && !m[1].startsWith('_')) exportedNames.push(m[1]);
  }
  /* `export { A, B as C }` 也要认，少了这条会把聚合导出当成没有导出 */
  const reExportRe = /^\s*export\s*\{([^}]+)\}/gm;
  for (const m of source.matchAll(reExportRe)) {
    for (const part of (m[1] ?? '').split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name && /^[A-Za-z_$][\w$]*$/.test(name) && !name.startsWith('_')) {
        exportedNames.push(name);
      }
    }
  }

  /* ── 显式 providerId（比命名反推更可信） ── */
  const declaredProviderIds: string[] = [];
  for (const m of source.matchAll(/providerId\s*:\s*['"`]([^'"`]+)['"`]/g)) {
    if (m[1] && !declaredProviderIds.includes(m[1])) declaredProviderIds.push(m[1]);
  }

  /* ── provider 列表 ── */
  const providers: string[] = [];
  for (const name of exportedNames) {
    const pid = providerIdFromExportName(name);
    if (pid && !providers.includes(pid)) providers.push(pid);
  }
  /**
   * 导出名推不出来时，退到显式 providerId。
   * **只取前几个**：一个包里 providerId 出现多次通常是同一批 provider 的
   * 重复书写，全部收下会把 `_test` 之类误当成正式 provider。
   */
  if (providers.length === 0 && declaredProviderIds.length > 0) {
    providers.push(...declaredProviderIds.slice(0, 4));
    warnings.push(
      '未能从导出名推断 provider，改用源码里的 `providerId` 字面量；请确认它和清单一致',
    );
  }

  /* ── 出站域名 ── */
  const hostCount = new Map<string, number>();
  for (const m of source.matchAll(/https?:\/\/([a-zA-Z0-9.-]+(?::\d+)?)/g)) {
    const host = (m[1] ?? '').toLowerCase();
    if (!host || LOOPBACK.has(host.split(':')[0]!)) continue;
    hostCount.set(host, (hostCount.get(host) ?? 0) + 1);
  }
  const allHosts = [...hostCount.keys()].sort();
  const cdnHosts = allHosts.filter((h) => CDN_HINTS.has(h));
  const hosts = allHosts.filter((h) => !CDN_HINTS.has(h));

  if (hosts.length === 0) {
    warnings.push('源码里没有扫描到任何出站域名 —— 该插件可能什么都连不了，或域名是运行时拼接的');
  }
  if (cdnHosts.length > 0) {
    warnings.push(
      `检测到 CDN 域名（${cdnHosts.join(', ')}）：多半只是加载前端 SDK，已从出站白名单里排除`,
    );
  }
  if (providers.length === 0) {
    warnings.push('没能推断出 provider id —— 必须手工填一个，否则清单不合法、加载会直接失败');
  }

  return {
    bytes: buf.length,
    sha256,
    providers,
    hosts,
    cdnHosts,
    exportedNames,
    declaredProviderIds,
    warnings,
  };
}

/**
 * 供 CLI 使用的 fs 包装：读文件后调 `scanPluginSource`。
 *
 * 只 `readFile`，不 `import()`。文件不是合法 UTF-8 时以**磁盘真实字节**为准
 * 重算 bytes/sha256 —— 否则清单里钉的哈希与加载器算出的永不相等，
 * 表现为"哈希明明对，加载却说 mismatch"，而原因是编码而不是内容。
 */
export async function scanPluginFile(path: string): Promise<PluginSourceFacts> {
  const buf = await readFile(path);
  const text = buf.toString('utf8');
  const facts = scanPluginSource(text);
  const roundTrip = Buffer.from(text, 'utf8');
  if (roundTrip.equals(buf)) return facts;
  return { ...facts, bytes: buf.length, sha256: sha256Hex(buf) };
}

/**
 * 构建运行时插件清单。
 *
 * `entry` **恒为 `index.mjs`**（Q-1）：上传的文件名常常含空格/中文/括号，
 * 而 `entry` 要参与闸门①的路径校验 —— 把这种名字写进清单等于把路径校验
 * 变成一个靠运气的东西。原始文件名只进响应体，绝不参与路径。
 *
 * `protocols` 默认写两种：运行时插件由 loader 交出 fetch，实际支持哪种由插件
 * 决定，而**声明得更宽不会让请求走错路** —— 数据面是按账户的 base_url
 * 投递的，这里只影响"它能被绑定到哪些别名"。写窄了反而让人以为不支持某协议。
 */
export function buildRuntimeManifest(input: {
  id: string;
  version: string;
  facts: PluginSourceFacts;
  description?: string;
  /** 落盘字节数。与 facts.bytes 不一致说明把 A 文件的哈希配到了 B 文件的体积上 */
  bytes?: number;
}): PluginManifest {
  const { id, version, facts } = input;
  if (input.bytes !== undefined && input.bytes !== facts.bytes) {
    throw new Error(
      `manifest bytes mismatch: facts.bytes=${facts.bytes} but input.bytes=${input.bytes}`,
    );
  }
  return {
    id,
    version,
    description: input.description ?? `本地安装的运行时插件（${id}）`,
    protocols: ['openai_chat', 'anthropic_messages'],
    permissions: {
      /**
       * 运行时插件**不声明可读路径**：它自己管凭据（登录流程写进
       * plugin_credentials），网关不替它读本机文件。
       * 这也是它与声明式插件最重要的安全差异，不该被随手填上路径。
       */
      readablePaths: [],
      allowedOutboundHosts: [...facts.hosts],
      mayDecryptSecrets: false,
      mayReadSystemCredentials: false,
    },
    runtime: {
      kind: 'esm',
      entry: 'index.mjs',
      sha256: facts.sha256,
      providers: [...facts.providers],
      loginHints: [],
    },
  };
}
