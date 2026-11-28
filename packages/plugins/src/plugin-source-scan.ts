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
  /**
   * 是否存在 `export default` 函数（D-55）。
   *
   * 加载器 `pickPluginExports` 的**第一优先级**就是 `mod['default']`，
   * 所以这个字段是"运行时能否加载"的直接判据，比导出名是否叫
   * `XxxAuthPlugin` 更接近事实。
   */
  hasDefaultExport: boolean;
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
 * 去掉分隔符并小写 —— 驼峰与 kebab 之间**唯一无损**的比较方式。
 *
 * `MiniMaxCode` 与 `minimax-code`、`mini-max-code` 三种写法的归一形态完全相同，
 * 所以这个函数能判断"两个名字是同一个词"，但不能区分连字符位置。区分只能靠
 * 源码里到底写了哪个字面量（见 `resolveProviderId`）。
 */
function normalizeProviderShape(s: string): string {
  return s.replace(/[-_.]/g, '').toLowerCase();
}

/** provider 字面量的合法形状（与 PROVIDER_ID_RE 同源，去掉长度下限即可） */
const PROVIDER_LITERAL_RE = /^[a-z][a-z0-9._-]{1,63}$/;

/**
 * 源码里像 provider id 的**带引号字面量**。
 *
 * 用于消解导出名反推的歧义。只取小写开头的短串：provider id 一定是小写
 * （它要能被 `{Camel}AuthPlugin` 无损往返），所以大写开头的字符串一定是别的东西
 * （类型名、消息、URL 片段），收进来只会增加误判。
 */
export function collectProviderLiterals(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/['"`]([a-z][a-z0-9._-]{1,63})['"`]/g)) {
    const v = m[1];
    if (v && PROVIDER_LITERAL_RE.test(v)) out.add(v);
  }
  return [...out];
}

/**
 * 从源码里读 `auth.provider` 声明的 provider id（D-55）。
 *
 * ── 为什么需要它 ──
 * 一批社区包（doubao-work 等）用 opencode 的 provider 插件格式：
 *
 *     export default async function DoubaoWorkProvider() {
 *       return { config, provider, auth: { provider: "doubao-work", methods, usage, loader } }
 *     }
 *
 * 它们**没有** `XxxAuthPlugin` 命名导出，但运行时完全可用 ——
 * 加载器第一优先级就是 `mod['default']`。而扫描器原先只按导出名反推，
 * 于是这类包被市场判成"不满足运行时契约"。
 *
 * ── 为什么取 `auth.provider` 而不是 `providerId` ──
 * `auth.provider` 是插件**向运行时注册**的那个 id，`methodsOf` 用它做
 * 严格比对（`declared === provider`）。取错这个词的后果是"装上了、
 * 加载成功、登录方式恒空"（D-33/D-51 的静默失效）。
 * `providerId` 只是源码里随手写的另一个字段，未必参与注册。
 *
 * ── 只认紧邻 `auth: {` 的那一个 ──
 * 一个包里 `provider:` 可能出现多次（`provider: { ... }` 是 opencode 的
 * 模型声明块，`auth: { provider: ... }` 才是注册）。用 `auth\s*:\s*{`
 * 定位到对象开头，再在其后一小段里找 `provider`，避免把模型声明块的键
 * 当成 provider id。窗口取 400 字符 —— 足够覆盖 `maxConcurrency`、
 * `usage` 之间那几行，又不会跑到别的对象里去。
 */
export function collectAuthProviderLiteral(source: string): string | null {
  for (const m of source.matchAll(/auth\s*:\s*\{/g)) {
    const start = (m.index ?? 0) + m[0].length;
    const window = source.slice(start, start + 400);
    /**
     * provider 可能写成字符串，也可能是 `provider: ID` 这种常量引用。
     * 字符串直接取；标识符则回源码里找 `const ID = "..."`。
     */
    const direct = /\bprovider\s*:\s*['"`]([^'"`]+)['"`]/.exec(window);
    if (direct?.[1]) return direct[1];
    const viaConst = /\bprovider\s*:\s*([A-Za-z_$][\w$]*)\s*[,}]/.exec(window);
    if (viaConst?.[1]) {
      const name = viaConst[1];
      const decl = new RegExp(
        `(?:const|let|var)\\s+${name}\\s*=\\s*['"\`]([^'"\`]+)['"\`]`,
      ).exec(source);
      if (decl?.[1]) return decl[1];
    }
  }
  return null;
}

/**
 * 从导出名解析 provider id，**用源码字面量消解驼峰歧义**。
 *
 * ── 为什么 `providerIdFromExportName` 还不够 ──
 * 那个函数把 `MiniMaxCode` 切成 `mini-max-code`，而 minimax 插件自己注册的
 * 是 `minimax-code`（源码 `id: "minimax-code"`、`auth.provider: "minimax-code"`）。
 * 连字符位置无法从驼峰还原 —— 这是信息丢失，不是 bug。
 *
 * 后果比"名字难看"严重得多：`pickPluginExports` 的宽松匹配
 * （`lower.startsWith(camel.toLowerCase())`）照样命中导出名，于是插件**加载成功**，
 * 而 `methodsOf` 比对 `auth.provider === provider` 失败后返回 `[]` ——
 * 界面表现为"这个 provider 不支持登录"，真实原因是**清单里的 id 和插件注册的 id 不是同一个词**。
 * 这正是 D-33 记录的那类静默失效。
 *
 * ── 解法 ──
 * 名字实际写在源码里。按"归一形态相同"筛出候选，唯一的那个就是答案；
 * 有多个候选时保留朴素结果（不猜），没有候选时也保留朴素结果。
 */
export function resolveProviderId(exportName: string, literals: readonly string[]): string | null {
  const naive = providerIdFromExportName(exportName);
  if (naive === null) return null;
  const core = exportName.slice(0, -'AuthPlugin'.length);
  const target = normalizeProviderShape(core);
  const candidates = [...new Set(literals.filter((l) => normalizeProviderShape(l) === target))];
  if (candidates.length === 1) return candidates[0]!;
  /** 多候选：朴素值在其中就用它，否则不猜（猜错等于把登录方式接错通道） */
  if (candidates.includes(naive)) return naive;
  return naive;
}


/**
 * 同目录依赖的**合法裸文件名**（D-38 多文件包）。
 *
 * 与 contracts 的 `runtimeConfigSchema.files[].name` 用同一套字符集：
 * 只允许一层同名目录、只允许 .mjs / .json。含 `..`、路径分隔符、
 * 绝对路径、URL 一律不接受 —— 清单里的名字会直接参与 `join(dir, name)`。
 */
export const SAFE_DEP_NAME_RE = /^[a-z0-9][a-z0-9._-]*\.(?:mjs|json)$/i;

export function isSafeDependencyName(name: string): boolean {
  return SAFE_DEP_NAME_RE.test(name);
}

/**
 * 在「会触发模块解析」的上下文里抓相对说明符。
 *
 * 三种写法都要认，缺一种就会装出一个 import 阶段才炸的残包：
 *   `import { x } from "./a.mjs"` / `import "./a.mjs"` / `import("./a.mjs")`
 *   `export { x } from "./a.mjs"`
 *   `new URL("./matrix-tools.json", import.meta.url)`（用 readFileSync 读数据文件）
 *
 * 这里刻意**连不合法的也抓回来**（`../`、子目录、非 .mjs/.json），
 * 交给调用方分别处理：合法的进依赖闭包，不合法的必须**报错拒绝**。
 * 若只抓合法的、把不合法的悄悄忽略，那就会装出一个「入口引用了
 * ../helper.mjs，但清单没钉它」的包 —— 一条绕过哈希闸门的旁路。
 */
const RELATIVE_SPEC_RE =
  /(?:from\s*|import\s*(?:\(\s*)?|new\s+URL\s*\(\s*)['"](\.\.?\/[^'"\s]+)['"]/g;

function collectRelativeSpecs(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(RELATIVE_SPEC_RE)) {
    if (m[1]) out.add(m[1]);
  }
  return [...out];
}

/**
 * 同目录相对依赖的文件名（D-38 多文件包）。
 *
 * 返回去重排序结果，保证同一份源码给出的文件集合稳定；统一小写，
 * 因为 Windows 文件系统大小写不敏感，`Foo.mjs` 与 `foo.mjs` 是同一个文件。
 */
export function scanRelativeRefs(source: string): string[] {
  const out = new Set<string>();
  for (const spec of collectRelativeSpecs(source)) {
    if (!spec.startsWith('./')) continue;
    const name = spec.slice(2).toLowerCase();
    if (isSafeDependencyName(name)) out.add(name);
  }
  return [...out].sort();
}

/**
 * 本协议**装不了**的相对引用：父目录、子目录、非 .mjs/.json 后缀。
 *
 * 静默忽略它们等于放行一个永远不会在预检页出现、也永远不会被钉哈希的
 * 依赖文件。宁可在安装时明确拒绝并列出清单，也不要让人对着
 * `import_failed: Cannot find module ...` 猜原因。
 */
export function scanUnsupportedRelativeRefs(source: string): string[] {
  const out = new Set<string>();
  for (const spec of collectRelativeSpecs(source)) {
    if (spec.startsWith('./') && isSafeDependencyName(spec.slice(2))) continue;
    out.add(spec);
  }
  return [...out].sort();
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
  /**
   * ── `async` / 生成器星号必须一起认（D-48）──
   *
   * 原来的正则只写 `export\s+(?:const|let|var|function|class)`，于是
   * `export async function CatPawAuthPlugin(...)` **一个导出都扫不到** ——
   * 而 catpaw / loomy 等一批社区包正是这么写的。后果不是"名字难看"：
   * 市场端点扫出 `providers: []`，直接以 `marketplace_incompatible`
   * （"这个包不满足 AIRouter 的运行时契约"）拒绝安装，而那句话把人
   * 引向"包不兼容"，与真因「扫描器少认一个关键字」毫无关系。
   *
   * 更隐蔽的是：加载器侧（`pickPluginExports`）根本不看源码正则，
   * 它拿 `Object.keys(mod)`，所以这些包**手工放进目录是能跑的**。
   * 两边判断口径不一致，表现成"同样的文件，手工装行、市场装不行"。
   *
   * `function\*` 与 `function` 都要：`export function* gen()` 合法且存在。
   * `default` 不在字母表里是有意的 —— 那由 `export default` 单独处理，
   * 而 `export default function Foo` 也应当被这条正则认到名字。
   */
  const exportRe =
    /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm;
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
  /**
   * 字面量先收集好，供 provider 消歧使用（见 `resolveProviderId`）。
   * 这不是"猜测"：provider id 就写在源码里，只是从导出名的驼峰还原会丢连字符位置。
   */
  const literals = collectProviderLiterals(source);
  const providers: string[] = [];
  for (const name of exportedNames) {
    const pid = resolveProviderId(name, literals);
    if (pid && !providers.includes(pid)) providers.push(pid);
  }

  /**
   * ── `export default` 是加载器的**第一优先级**，这里必须同样对待（D-55）──
   *
   * `pickPluginExports`（加载器）的第 556 行是：
   *
   *     if (isFactory(mod['default'])) return mod['default']
   *
   * 也就是说**只要包里有一个 `export default` 函数，运行时就一定能加载它**，
   * 与名字叫什么都不相干。而市场端原先只认 `XxxAuthPlugin` 这个命名惯例，
   * 于是两边口径分叉：
   *
   *   · doubao-work 包：`export default async function DoubaoWorkProvider()`
   *     返回完整的 `{ config, provider, auth: { provider, methods, usage, loader } }`
   *     —— 运行时跑得通，市场却报"不满足运行时契约"
   *
   * 这已经是**同一类缺陷的第二个实例**（D-48 是正则漏认 `async`，
   * 这次是判据只认命名不认能力）。两次的报错文案都把人引向"包不兼容"，
   * 与真因"市场端判据比加载器窄"毫无关系。
   *
   * 所以判据改成和加载器同源：**导出名推不出时，看有没有 default 函数**。
   * provider id 仍然优先取源码里的 `auth.provider` 字面量 —— 那是插件
   * 自己注册的 id，比按文件名猜准得多。
   */
  if (providers.length === 0) {
    const authProvider = collectAuthProviderLiteral(source);
    if (authProvider) {
      providers.push(authProvider);
      warnings.push(
        `未从导出名推断 provider，改用源码里 \`auth.provider\` 声明的 \`${authProvider}\``
        + '（该包用 `export default` 而非 `XxxAuthPlugin` 命名导出，加载器同样能识别）',
      );
    }
  }
  /**
   * 再退一步：显式 `providerId` 字面量。
   * **只取前几个**：一个包里 providerId 出现多次通常是同一批 provider 的
   * 重复书写，全部收下会把 `_test` 之类误当成正式 provider。
   */
  if (providers.length === 0 && declaredProviderIds.length > 0) {
    providers.push(...declaredProviderIds.slice(0, 4));
    warnings.push(
      '未能从导出名推断 provider，改用源码里的 `providerId` 字面量；请确认它和清单一致',
    );
  }
  /**
   * 最后才判"不兼容"。注意判据里包含 `hasDefaultExport`：
   * 有 default 函数就说明加载器能挑到它，此时**不该**因为名字不规则拒装 ——
   * 那正是这次要修的东西。
   */
  const hasDefaultExport = exportedNames.includes('default') || /^\s*export\s+default\s/m.test(source);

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
  /**
   * provider 与「源码里写了但没被采用」的候选不一致时如实提示。
   * 装完登不上最常见的原因就是这个：清单里的 id 和插件注册的 id 不是同一个词，
   * 加载会"成功"、登录方式恒空（D-33 的静默失效）。
   */
  const unused = literals.filter((l) => {
    if (providers.includes(l)) return false;
    return providers.some((p) => normalizeProviderShape(p) === normalizeProviderShape(l));
  });
  if (unused.length > 0) {
    warnings.push(
      `provider 名字有歧义：清单取 ${providers.join(', ')}，源码里还出现了 ${unused.join(', ')}`
      + ' —— 若登录方式为空，请把这里改成插件实际注册的那个 id',
    );
  }

  return {
    bytes: buf.length,
    sha256,
    providers,
    hosts,
    cdnHosts,
    exportedNames,
    declaredProviderIds,
    hasDefaultExport,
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
  /**
   * 入口之外的同目录依赖（D-38 多文件包）。每个都必须带服务端**实测**的
   * sha256 —— 用客户端声明值等于让人给一份没审过的代码背书。
   */
  files?: Array<{ name: string; sha256: string }>;
  /**
   * 安装来源（D-62）。只有**从市场装的**才传；手动上传的文件没有上游可查，
   * 更新检查对它只能回答"未知"而不是"最新"。
   */
  origin?: PluginManifest['origin'];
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
    /** `undefined` 时整个字段不出现 —— 手装的清单与以前逐字一致 */
    ...(input.origin ? { origin: input.origin } : {}),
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
      /** 老的单文件插件传空数组，schema 逐字兼容 */
      files: [...(input.files ?? [])],
    },
  };
}
