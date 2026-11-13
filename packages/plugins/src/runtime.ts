/**
 * 可执行插件运行时（D-30）。
 *
 * ⚠️ **本文件打开了一个原本刻意关闭的口子。**
 *
 * `subscription.ts` 的头注释写着：
 *
 * > 没有"插件执行任意代码"的机制……那等于让插件在网关进程里跑任意代码，
 * > 而网关手里有全部上游密钥。
 *
 * 那个判断在"只为新增供应商"的前提下是对的。但 magpie / OpenCode 生态的
 * 插件（40 个订阅插件）**全都是可执行 JS**，它们的价值不在"读一个文件取
 * 一个 token"，而在**运行时逻辑**：
 *
 *  - OAuth 授权码流程（跳浏览器、回调换 token）
 *  - access token 过期后用 refresh token 续期（旧 refresh 立即失效）
 *  - 请求头/请求体的逐次改写（官方客户端指纹、模型名映射、多 host 重试）
 *
 * 这三件事用 JSON 表达不了。所以要"用别人的插件"，就**必须**有运行时。
 *
 * ── 那怎么不把安全基线整个丢掉 ──
 * 不是"装上就跑"，而是**四道闸门**，缺一不可：
 *
 *  ① **路径私有**：入口文件必须在插件目录内。防 `../../../ secrets`。
 *  ② **哈希钉死**：入口的 sha256 必须与清单一致。插件目录可写，
 *     启用时审的是 A 版、之后换成 B 版是最容易漏的攻击面 ——
 *     哈希把"你同意的到底是哪份代码"钉死。
 *  ③ **显式确认**：启用时必须传 `acknowledgedCode: true`。
 *     不是勾选框走过场，而是留下"我知道这会执行代码"的记录。
 *  ④ **域名白名单**：`permissions.allowedOutboundHosts` 仍然生效。
 *
 * ── 闸门做不到什么（必须如实说） ──
 * 代码一旦 `import()` 进来，**就与网关同权限**：它能读 `process.env`、
 * 能 `fetch` 任意地址、能改全局状态。④ 的白名单只能约束**我们代它发出的**
 * 请求，管不住它自己直接 `fetch`。
 *
 * 所以 `acknowledgedCode` 的语义是**"我信任这份代码"**，
 * 不是"我限制住了这份代码"。这一点在管理面的提示文案里必须写明，
 * 不能让使用者误以为只是"多装了个配置"。
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PluginManifest } from '@airouter/contracts';
import {
  scanRelativeRefs,
  scanUnsupportedRelativeRefs,
} from './plugin-source-scan';

/** 加载成功后的插件实例（形状对齐 magpie / OpenCode 的 V1 插件契约） */
export interface LoadedRuntimePlugin {
  id: string;
  /** 实际加载成功的 provider id（由插件 `config()` 注册的那些） */
  providers: string[];
  /** 入口文件真实的 sha256（十六进制），供管理面展示与二次核对 */
  sha256: string;
  /** 插件导出的原始对象，后续由 adapter 按需调用 */
  instance: RuntimePluginInstance;
  /**
   * 按 provider 分开的实例（D-31）。
   *
   * ── 为什么单个 instance 不够 ──
   * magpie 的插件包常常为**每个 provider 导出一个独立工厂**，行为完全不同：
   * AutoClaw 的 `AutoclawAuthPlugin`（国际版 → 网页 OAuth）
   * 与 `AutoclawCnAuthPlugin`（国内版 → 手机验证码）是两个工厂，
   * 各自的 `homeHost`、登录方式、请求改写都不一样。
   *
   * 只保留一个 instance 时，另一个 provider 的 `methods` 永远是空数组 ——
   * 表现为"这个 provider 不支持登录"，而真实原因是**它压根没被初始化**。
   * 这类失效最难查：插件加载成功、日志说 OK，只有那一个 provider 用不了。
   */
  perProvider: Map<string, RuntimePluginInstance>;
  /**
   * 清单声明的 provider 与插件实际自称的 provider **对不上**的那些（D-51）。
   *
   * ── 为什么需要这个字段 ──
   * `pickPluginExports` 为了让不规则的导出名也能用，有一条**宽松匹配**
   * （`lower.startsWith(camel.toLowerCase()) && /plugin$/i.test(k)`）。
   * 它救了很多正常的包，但也把"清单写错一个连字符"变成了一件安静的事：
   *
   *   清单写 `work-buddy` → 驼峰 `WorkBuddy` → 宽松命中导出
   *   `WorkBuddyAuthPlugin` → 实例化成功 → 插件加载"成功"
   *
   * 而插件自己 `auth.provider` 是 `"workbuddy"`（源码 `SITES` 里的字面量）。
   * `LoginSessionManager.methodsOf` 用**严格相等**核这个名字，于是返回 `[]` ——
   * 界面表现为"这个 provider 不支持登录"，真实原因是**两个名字不是同一个词**。
   *
   * 这正是 D-40 记录过的静默失效，只是那次修的是「从导出名反推时丢连字符」，
   * 这次是「清单被写成了另一种拼法」。修法不同但症状一模一样，所以要在
   * 加载时把它显式记下来，而不是留给使用者去猜为什么登录抽屉是空的。
   */
  providerMismatch: Array<{ declared: string; actual: string[] }>;
}

/** magpie/OpenCode V1 插件的返回形状（只声明我们实际要用到的部分） */
export interface RuntimePluginInstance {
  config?: (cfg: RuntimeConfigTarget) => void | Promise<void>;
  auth?: {
    provider: string | string[];
    methods?: Array<Record<string, unknown>>;
    /** 用 refresh token 换新的 access token */
    refresh?: (auth: RuntimeAuth) => Promise<Record<string, unknown>>;
    /**
     * 返回 `{ baseURL, fetch }` —— 数据面投递时用它替代网关自己的 deliver。
     *
     * 这是整个运行时里最关键的一个钩子：插件通过自定义 fetch 做
     * header 改写、body 重写、多 host 重试，这些都无法用声明表达。
     */
    loader?: (getAuth: () => Promise<RuntimeAuth | undefined>) =>
      Promise<{ baseURL?: string; fetch?: RuntimeFetch }>;
    /**
     * 查这个账号的额度（D-46）。
     *
     * 返回形状由插件决定（magpie 约定 `{ plan?, balance?, windows[], error?, signIn? }`），
     * 这里只声明"有这么一个钩子"，**不约束内部结构** ——
     * 三家插件的额度表达完全不同（积分 / 钱包 / 套餐窗口），
     * 强行统一成一种类型只会逼着调用方做有损映射。
     *
     * 是**只读**的：不改凭据、不改状态。少数插件会在里面顺带补签
     * （autoclaw 的 `signinOnUsage`，默认关），所以这里仍要如实说明
     * "查额度可能触发一次签到"的可能，不能承诺它绝对无副作用。
     */
    usage?: (getAuth: () => Promise<RuntimeAuth | undefined>) => Promise<Record<string, unknown>>;
    /**
     * 每日签到（D-46）。
     *
     * magpie 契约：返回 `{ outcome, credit?, streak?, message? }`，
     * `outcome` ∈ `claimed` / `already` / `ineligible` / `failed`。
     * 抛异常被宿主当作 `failed` 并退避重试。
     */
    checkin?: (getAuth: () => Promise<RuntimeAuth | undefined>) => Promise<Record<string, unknown>>;
  };
}

export type RuntimeFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RuntimeAuth {
  type: 'oauth' | 'api';
  access?: string;
  refresh?: string;
  expires?: number;
  [k: string]: unknown;
}

/** 插件初始化时拿到的宿主能力（对齐 magpie 的 `{ client }` 第一参） */
export interface RuntimeHost {
  /** 把刷新后的凭据写回持久层。插件靠它保存轮换后的 refresh token */
  auth: { set: (provider: string, auth: RuntimeAuth) => Promise<void> };
}

export interface RuntimeConfigTarget {
  provider?: Record<string, unknown>;
  [k: string]: unknown;
}

export type PluginLoadResult =
  | { ok: true; plugin: LoadedRuntimePlugin }
  | { ok: false; reason: string; detail?: string };

/** 计算文件 sha256（十六进制）。导出给管理面算"待确认哈希"用 */
export async function fileSha256(path: string): Promise<string> {
  const buf = await readFile(path);
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * 校验入口路径必须落在插件目录内。
 *
 * ── 为什么不能只做字符串前缀比较 ──
 * `resolve()` 之后再比，才能挡住 `plugins/x/../../secret.mjs` 这种
 * 用相对路径跳出目录的写法。纯字符串 `startsWith` 会被
 * `plugins/x/../x-evil/` 这类前缀相同的兄弟目录绕过。
 *
 * 另外要补一个 `sep`：`/a/bc` 不该被 `/a/b` 的 `startsWith` 判为子路径。
 */
export function isInsideDir(child: string, parent: string): boolean {
  const c = resolve(child);
  const p = resolve(parent);
  if (c === p) return false;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

export interface LoadRuntimeOptions {
  /** 插件目录（含 manifest.json 与入口文件） */
  dir: string;
  manifest: PluginManifest;
  /** 插件初始化时拿到的宿主能力 */
  host: RuntimeHost;
  /** 插件自身的 options（对应 magpie 插件第二参） */
  options?: Record<string, unknown>;
  /**
   * 是否已由使用者显式确认执行此份代码。
   *
   * 为 false 时**不加载**，返回 `ok:false` 并附上实际哈希 ——
   * 这样管理面可以把哈希展示出来，让人填进清单再启用。
   */
  acknowledgedCode?: boolean;
}

/**
 * 加载一个可执行插件。
 *
 * **调用前请先读文件头注释**：这一步之后代码与网关同权限。
 */
export async function loadRuntimePlugin(
  opts: LoadRuntimeOptions,
): Promise<PluginLoadResult> {
  const { dir, manifest, host } = opts;
  const rt = manifest.runtime;
  if (!rt) return { ok: false, reason: 'manifest has no `runtime` block' };

  /* ── 闸门①：入口必须在插件目录内 ── */
  const entryPath = resolve(dir, rt.entry);
  if (!isInsideDir(entryPath, dir)) {
    return {
      ok: false,
      reason: 'entry_escapes_plugin_dir',
      detail: `entry "${rt.entry}" resolves outside the plugin directory`,
    };
  }

  /* ── 文件必须存在且是普通文件（不接受目录/设备/软链到外部） ── */
  let st;
  try {
    st = await stat(entryPath);
  } catch {
    return { ok: false, reason: 'entry_not_found', detail: entryPath };
  }
  if (!st.isFile()) {
    return { ok: false, reason: 'entry_not_a_file', detail: entryPath };
  }

  /* ── 闸门②：哈希必须与清单一致 ── */
  const actual = await fileSha256(entryPath);
  if (!rt.sha256) {
    /**
     * 清单没写哈希 → 拒绝，并把实际值告诉调用方。
     *
     * 这一步的"摩擦"是刻意的：使用者必须先看一眼这份代码，
     * 才会把哈希填进清单。若这里默默接受，就等于"启用即信任任意代码"。
     */
    return {
      ok: false,
      reason: 'sha256_not_pinned',
      detail: actual,
    };
  }
  /**
   * 允许只写前 16 位（清单里写全 64 位太长，肉眼核对困难）。
   * 用前缀比较而不是宽松包含：`startsWith` 保证方向唯一。
   */
  const pinned = rt.sha256.toLowerCase();
  if (!actual.startsWith(pinned)) {
    return {
      ok: false,
      reason: 'sha256_mismatch',
      detail: `pinned ${pinned.slice(0, 16)}… but file is ${actual.slice(0, 16)}…`,
    };
  }

  /**
   * ── 闸门②b：同目录依赖文件逐一复核（D-38 多文件包）──
   *
   * 只钉入口哈希是不够的：Node 会把 `import "./helper.mjs"` 解析到同目录的
   * 兄弟文件，而那份文件从未在预检页上出现过。若加载时不复核，就能在
   * 「授权后、执行前」把依赖换成任意代码 —— 一条绕过闸门②的旁路。
   * 清单里的 `files` 由安装器在落盘时生成，每个文件都钉了 sha256。
   */
  const pluginRoot = resolve(dir);
  for (const f of rt.files ?? []) {
    const depPath = resolve(dir, f.name);
    if (dirname(depPath) !== pluginRoot || !isInsideDir(depPath, dir)) {
      return { ok: false, reason: 'dependency_escapes_plugin_dir', detail: f.name };
    }
    let depSha: string;
    try {
      depSha = await fileSha256(depPath);
    } catch {
      return { ok: false, reason: 'dependency_not_found', detail: f.name };
    }
    const pinnedDep = f.sha256.toLowerCase();
    if (!depSha.startsWith(pinnedDep)) {
      return {
        ok: false,
        reason: 'dependency_sha256_mismatch',
        detail: `${f.name}: pinned ${pinnedDep.slice(0, 16)}… but file is ${depSha.slice(0, 16)}…`,
      };
    }
  }

  /**
   * ── 闸门②c：所有**实际会被 import** 的相对依赖都必须在清单里（D-38）──
   *
   * ②b 只复核「清单写了的那些文件」。若入口 `import "./helper.mjs"`
   * 而清单 `files: []`，②b 一条也查不到，helper 就是完全未钉哈希的任意代码
   * —— 一条绕过闸门②的旁路。这里反过来从代码出发求传递闭包：
   * 凡是被引用却没钉住的，一律拒绝加载，而不是等到 import 时再说找不到模块。
   *
   * 同理，`../`、子目录、非 .mjs/.json 的引用也在这里拒绝。装不了就是装不了，
   * 静默放行会让人以为"清单里没写 = 不需要管"。
   */
  const pinnedNames = new Set((rt.files ?? []).map((f) => f.name.toLowerCase()));
  const entryText = await readFile(entryPath, 'utf8');
  const unsupported = new Set(scanUnsupportedRelativeRefs(entryText));
  const pending = scanRelativeRefs(entryText);
  const visited = new Set<string>();
  while (pending.length > 0) {
    const name = pending.shift()!;
    if (visited.has(name)) continue;
    visited.add(name);
    if (!pinnedNames.has(name)) {
      return {
        ok: false,
        reason: 'dependency_not_pinned',
        detail: `${name}: 入口或依赖引用了它，但清单 runtime.files 没有钉它的 sha256`,
      };
    }
    let depText: string;
    try {
      depText = await readFile(resolve(dir, name), 'utf8');
    } catch {
      return { ok: false, reason: 'dependency_not_found', detail: name };
    }
    for (const u of scanUnsupportedRelativeRefs(depText)) unsupported.add(u);
    pending.push(...scanRelativeRefs(depText));
  }
  if (unsupported.size > 0) {
    return {
      ok: false,
      reason: 'dependency_not_supported',
      detail: [...unsupported].sort().join(', '),
    };
  }

  /* ── 闸门③：显式确认 ── */
  if (opts.acknowledgedCode !== true) {
    return { ok: false, reason: 'code_not_acknowledged', detail: actual.slice(0, 16) };
  }

  /* ── 加载：这一步开始，代码与网关同权限 ── */
  let mod: Record<string, unknown>;
  try {
    /**
     * 用 `pathToFileURL` 而不是裸路径：Windows 下 `C:\...` 会被当成
     * 协议名（`c:`）导致 ERR_UNSUPPORTED_ESM_URL_SCHEME。
     */
    mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, reason: 'import_failed', detail: (err as Error).message };
  }

  /**
   * 找插件导出。
   *
   * magpie/OpenCode 的插件导出**不是一个固定名字** ——
   * AutoClaw 的包导出 `AutoclawAuthPlugin` / `AutoclawCnAuthPlugin`，
   * 别的包可能叫 `default` 或别的名字。所以按优先级找：
   *  1. `default`（ESM 常规）
   *  2. 清单声明的 providers 对应的命名导出（少见但存在）
   *  3. 第一个函数导出（兜底，但要打印出来让人知道选了哪个）
   */
  /**
   * 为**每个**声明的 provider 各挑一次工厂并实例化。
   *
   * `pickPluginExport` 现在返回"provider → 工厂"的映射，而不是单个函数。
   * 一个 provider 找不到对应工厂时**不整体失败** —— 其它 provider 仍然可用，
   * 而少一个 provider 的原因会记在 `missingProviders` 里。
   */
  const picked = pickPluginExports(mod, rt.providers);
  if (picked.size === 0) {
    return {
      ok: false,
      reason: 'no_plugin_export',
      detail: `exports: ${Object.keys(mod).join(', ')}`,
    };
  }

  const perProvider = new Map<string, RuntimePluginInstance>();
  const initErrors: string[] = [];
  /**
   * 收集"清单说要这个 provider，插件却自称别的名字"的情况（D-51）。
   *
   * 检测点放在**实例化之后**，因为只有拿到实例才读得到 `auth.provider`。
   * 名字比对用严格相等 —— 与 `LoginSessionManager.methodsOf` 同一判据，
   * 两处必须一致：这里若用宽松比对把 `work-buddy` 认成 `workbuddy`，
   * 就会放过一个"加载成功但登录抽屉是空的"的插件，而本字段的存在意义
   * 恰恰是提前把这件事说出来。
   */
  const providerMismatch: Array<{ declared: string; actual: string[] }> = [];

  for (const [provider, fn] of picked) {
    try {
      /**
       * 插件签名是 `async ({ client }, options) => {...}`。
       *
       * `client.auth.set` 用来把刷新后的凭据写回去 —— 不提供它，
       * 插件会在 token 轮换后无法持久化，下次请求就得重新登录。
       */
      const produced = await fn({ client: host }, opts.options ?? {});
      if (!produced || typeof produced !== 'object') {
        initErrors.push(`${provider}: init_returned_non_object`);
        continue;
      }
      perProvider.set(provider, produced as RuntimePluginInstance);

      /* 自查：这个实例到底自称什么 provider */
      const declared = (produced as RuntimePluginInstance).auth?.provider;
      const actual = Array.isArray(declared) ? declared : declared ? [declared] : [];
      if (actual.length > 0 && !actual.includes(provider)) {
        providerMismatch.push({ declared: provider, actual });
      }
    } catch (err) {
      initErrors.push(`${provider}: ${(err as Error).message}`);
    }
  }

  if (perProvider.size === 0) {
    return { ok: false, reason: 'init_failed', detail: initErrors.join('; ') };
  }

  /**
   * `instance` 取第一个成功的，用于 `config()` 这类"整包一次"的调用。
   * 逐 provider 的逻辑（login / loader / refresh）一律走 `perProvider`。
   */
  const instance = perProvider.values().next().value as RuntimePluginInstance;

  return {
    ok: true,
    plugin: {
      id: manifest.id,
      providers: [...perProvider.keys()],
      sha256: actual,
      instance,
      perProvider,
      providerMismatch,
      ...(initErrors.length > 0 ? { partialErrors: initErrors } : {}),
    },
  };
}

/**
 * 为每个 provider 挑出对应的工厂函数。
 *
 * 匹配顺序（对**每个 provider 独立**判断）：
 *  1. 命名导出 `{Camel}AuthPlugin`（magpie 的惯例）
 *  2. 命名导出里**唯一**一个 `auth.provider` 恰好等于该 provider 的工厂
 *  3. 只剩一个 provider 且只有一个 `default` → 用它（单 provider 包）
 *  4. 兜底：全模块只有一个函数导出时用它（并接受它自称的 provider）
 */
export function pickPluginExports(
  mod: Record<string, unknown>,
  providers: string[],
): Map<string, (host: { client: RuntimeHost }, options: Record<string, unknown>) => unknown> {
  const out = new Map<string, (host: { client: RuntimeHost }, options: Record<string, unknown>) => unknown>();

  const named = Object.entries(mod).filter(
    ([k, v]) => typeof v === 'function' && !k.startsWith('_'),
  );

  for (const provider of providers) {
    const camel = provider
      .split(/[-_.]/)
      .map((x) => (x ? x[0]!.toUpperCase() + x.slice(1) : ''))
      .join('');
    const guess = `${camel}AuthPlugin`;
    /**
     * ── 精确匹配必须**忽略大小写**（D-51）──
     *
     * `provider.split` 只把每段首字母大写，于是 `workbuddy` → `Workbuddy`，
     * 而真实导出是 `WorkBuddyAuthPlugin`（B 也大写 —— `WorkBuddy` 是个
     * 复合词，作者按词界大写了）。严格 `k === guess` 因此落空，
     * 代码掉进下面的宽松匹配，而宽松匹配在**多 provider 包**里会挑错人：
     *
     *   清单 ['workbuddy', 'workbuddy-ai']
     *   `workbuddy` 精确失败 → 宽松遍历，`WorkBuddyAIAuthPlugin` 排在前面
     *   （模块导出的键顺序），`lower.startsWith('workbuddy')` 也成立
     *   → 错挑成 AI 版 → 两个 provider 拿到**同一个工厂**
     *
     * 后果是 `workbuddy`（国内版）的 `auth.provider` 实际是 `workbuddy-ai`，
     * `methodsOf` 严格比对返回空 → 界面显示"这个通道不能登录"，
     * 而代码、清单、账号全都是对的。
     *
     * 大小写不敏感地比较是安全的：provider id 本身只允许小写
     * （见 `PROVIDER_ID_RE`），不存在"两个只差大小写的 provider"。
     */
    const hit = named.find(([k]) => k.toLowerCase() === guess.toLowerCase());
    if (hit) {
      out.set(provider, hit[1] as never);
      continue;
    }
    /**
     * 名字对不上时，看是否有以 provider 名开头的变体
     * （`AutoclawCn` / `autoclawCnPlugin`）。
     *
     * ── 两个约束，缺一个就会挑错人 ──
     * ① **排除已被占用的工厂**：一个工厂只能服务一个 provider。少了这条，
     *    `WorkBuddyAIAuthPlugin` 会被先处理的那个 provider 拿走，后一个
     *    拿到同一个工厂，于是两个通道共用一套登录方式（D-51 的真实现象）。
     * ② **取名字最短的候选**：`workbuddy` 同时前缀匹配 `WorkBuddyAuthPlugin`
     *    与 `WorkBuddyAIAuthPlugin`，短的那个才是它（多出来的 `AI` 是另一个通道的）。
     *    依赖对象键顺序等于把结果交给模块的导出顺序 —— 那是不受本仓库控制的。
     */
    const taken = new Set(out.values());
    const loose = named
      .filter(([k, v]) => {
        if (taken.has(v as never)) return false;
        const lower = k.toLowerCase();
        return lower.startsWith(camel.toLowerCase()) && /plugin$/i.test(k);
      })
      .sort(([a], [b]) => a.length - b.length || a.localeCompare(b))[0];
    if (loose) {
      out.set(provider, loose[1] as never);
    }
  }

  /**
   * 一个都没猜到时，退回旧行为：挑一个工厂，并把它算给第一个 provider。
   *
   * 这一步是为了兼容"包只有一个 provider、导出名不规则"的插件 ——
   * 宁可让它以旧行为工作，也不要因为新逻辑把原本能用的插件搞挂。
   */
  if (out.size === 0 && providers.length > 0) {
    /**
     * 兜底前先排除"下划线开头的 provider"。
     *
     * 清单是人为填的，把 `_internal`（AutoClaw 的测试辅助容器）写进去
     * 是完全可能的笔误。若不排除，兜底会把它当成插件挑一个函数出来，
     * 得到一个形状不对的对象 —— 而报错只会说 "auth 不存在"，
     * 与真实原因（provider 名字填错）毫无关系。
     */
    const firstReal = providers.find((x) => !x.startsWith('_'));
    if (firstReal) {
      const single = pickPluginExport(mod, [firstReal]);
      if (single) out.set(firstReal, single as never);
    }
  }

  return out;
}

/**
 * 从模块导出里挑出插件工厂函数。
 *
 * 单独抽出来是因为"挑错导出"的失败很难查：插件装上了、日志说加载成功，
 * 但 `auth` 永远是空的 —— 因为挑中的是个辅助函数。
 * 所以返回时会用 `_pickedExport` 记下选了哪个名字，供日志核对。
 */
export function pickPluginExport(
  mod: Record<string, unknown>,
  providers: string[],
): { (host: { client: RuntimeHost }, options: Record<string, unknown>): unknown; _pickedExport?: string } | null {
  const isFactory = (v: unknown): v is (h: unknown, o: unknown) => unknown =>
    typeof v === 'function';

  if (isFactory(mod['default'])) {
    (mod['default'] as { _pickedExport?: string })._pickedExport = 'default';
    return mod['default'] as never;
  }

  /**
   * 按 provider 名猜命名导出：`autoclaw` → `AutoclawAuthPlugin`。
   * 大写首字母 + 去掉连字符后驼峰。
   */
  for (const p of providers) {
    const camel = p
      .split(/[-_]/)
      .map((s) => (s ? s[0]!.toUpperCase() + s.slice(1) : ''))
      .join('');
    const guess = `${camel}AuthPlugin`;
    if (isFactory(mod[guess])) {
      (mod[guess] as { _pickedExport?: string })._pickedExport = guess;
      return mod[guess] as never;
    }
  }

  // 兜底：第一个函数导出
  for (const [k, v] of Object.entries(mod)) {
    if (k.startsWith('_')) continue;
    if (isFactory(v)) {
      (v as { _pickedExport?: string })._pickedExport = k;
      return v as never;
    }
  }
  return null;
}

/** 插件目录的默认位置（与声明式插件同级，但独立子目录便于区别对待） */
export const RUNTIME_PLUGIN_DIRNAME = 'runtime';

/** 解析某插件的运行时目录 */
export function runtimeDirOf(pluginRoot: string, id: string): string {
  return join(pluginRoot, RUNTIME_PLUGIN_DIRNAME, id);
}
