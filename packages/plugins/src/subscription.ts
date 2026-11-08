/**
 * 插件执行边界（FR-24 / FR-25）。
 *
 * ⚠️ **能力冻结声明（D-20 / 2026-11-08）**：本文件实现的「按清单声明路径
 * 读取本机凭据」能力，**不计入当前版本的已交付功能范围**。原因是
 * Q-14 / Q-18（自动发现默认策略、凭据路径清单与逐插件授权方式）尚未定稿，
 * 而 00 文档原文规定「未定稿前不得开始凭据读取实现」。裁决选择不追溯
 * 删除已有代码，而是把它标记为**冻结**：默认全停、自动发现默认关闭，
 * 未经逐项 `acknowledgedPaths` 显式授权不会读取任何凭据文件。
 * 待 Q-14 / Q-18 定稿并完成独立安全复验后，方可解除冻结并计入交付。
 * 详见 [00 文档 D-20](../../../docs/00-文档总览与决策口径.md)。
 *
 * ── 这里的核心问题是"信任边界"，不是"功能实现" ──
 *
 * 插件要读本机凭据（Cursor / Copilot 等已登录工具的 token），
 * 用途是把它包装成一个上游 provider。技术上很简单：
 * 读文件 → 取 token → 拼请求头。难的是**怎么保证它只做这件事**。
 *
 * 三条边界，对应三种真实的失控方式：
 *
 *  ① **只读授权的路径**。插件声明 `~/.cursor/`，就不能读 `~/.ssh/`。
 *     实现上不靠"插件自觉"，而是在真正 `readFile` 之前过
 *     `checkReadablePath`（见 loader.ts）。
 *
 *  ② **只发出授权的域名**。声明了 `api.cursor.sh` 就不能发
 *     `evil.example.com` —— 否则一个"读 token 再发到外部"的插件
 *     就是完整的凭据窃取链。在拼请求前过 `checkOutboundHost`。
 *
 *  ③ **失败不能扩散**。插件抛错必须被**就地捕获**，返回"该插件不可用"，
 *     而不是让整个候选展开失败（FR-25 的硬要求）。
 *
 * ── 一个刻意的能力缺失 ──
 *
 * 没有"插件执行任意代码"的机制。插件只是**声明 + 数据**：
 * 清单说"读哪个文件、用哪个域名、走哪个协议"，
 * 由本文件的 `SubscriptionPluginAdapter` 统一执行。
 *
 * 为什么不支持插件自带代码：那等于让插件在网关进程里跑任意代码，
 * 而网关手里有全部上游密钥。为了"灵活性"付出这个代价，
 * 在单人自用场景下完全不划算。需要新供应商时，
 * 加一个声明式配置即可，不需要执行代码。
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { PluginManifest } from '@airouter/contracts';
import { checkOutboundHost, checkReadablePath } from './loader';

/** 插件能产出的上游形态。PRD 明确只允许这两种（FR-24） */
export type PluginProtocol = 'openai_chat' | 'anthropic_messages';

export interface PluginCredential {
  /** 从本机文件里读到的原始值。**绝不出现在日志、错误体、导出里** */
  token: string;
  /** 该凭据来自哪个文件（用于审计与"从哪读的"的追溯） */
  sourcePath: string;
  /** 读取时间 */
  readAt: Date;
}

export interface PluginModel {
  /** 模型 id */
  id: string;
  /** 显示名 */
  displayName: string;
  /** 来源插件 id。**所有插件上报的模型都必须带上** ——
   *  否则使用者看不出这个模型是哪来的，停用插件时也无从追溯 */
  pluginId: string;
}

export interface PluginUpstream {
  pluginId: string;
  baseUrl: string;
  protocol: PluginProtocol;
  authStyle: 'bearer' | 'x-api-key';
  /** 该插件的模型列表 */
  models: PluginModel[];
}

export type PluginErrorCode =
  | 'plugin_not_enabled'
  | 'path_not_declared'
  | 'escapes_declared_root'
  | 'read_failed'
  | 'credential_parse_failed'
  | 'host_not_allowed'
  | 'plugin_failed';

export type PluginResult<T> =
  | { ok: true; value: T }
  | { ok: false; errorCode: PluginErrorCode; message: string };

/**
 * 订阅型插件的声明式配置。
 *
 * 这些字段**不是**从插件代码里来的，而是清单里的一段 `subscription` 配置。
 * 之所以要求声明而不是让插件"自己拼"，是为了让使用者
 * 在启用前能一眼看清"它会读什么、发到哪"。
 */
export interface SubscriptionConfig {
  /** 凭据文件路径（必须是 permissions.readablePaths 里的某个） */
  credentialPath: string;
  /**
   * 如何从文件内容里取 token。
   *
   * 只支持两种最小形态，不做通用的 JSONPath 或正则 ——
   * 那会变成"插件能在你的文件里任意搜索"，而使用者无法预判读到什么。
   */
  credentialSource:
    | { kind: 'raw_text' }
    | { kind: 'json_field'; fieldPath: string };
  /** 上游 base_url（域名必须在 allowedOutboundHosts 里） */
  baseUrl: string;
  protocol: PluginProtocol;
  authStyle: 'bearer' | 'x-api-key';
  /** 该订阅可用的模型（静态声明，因为订阅接口通常不提供 /v1/models） */
  models: Array<{ id: string; displayName?: string }>;
}

/**
 * 从清单里读订阅配置。
 *
 * 现在 `subscription` 已经是 schema 里的正式字段，所以直接读类型化值。
 * 保留运行期再校验一遍（`typeof` 检查）不是多余的：
 * 调用方可能传进来的是**没经过 validateManifest 的对象**
 * （比如从库里反序列化、或测试直接构造），那时这些字段可能不存在。
 */
export function readSubscriptionConfig(manifest: PluginManifest): SubscriptionConfig | null {
  const raw = (manifest as unknown as Record<string, unknown>).subscription;
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;

  if (typeof c.credentialPath !== 'string' || c.credentialPath === '') return null;
  if (typeof c.baseUrl !== 'string' || c.baseUrl === '') return null;
  if (c.protocol !== 'openai_chat' && c.protocol !== 'anthropic_messages') return null;
  if (c.authStyle !== 'bearer' && c.authStyle !== 'x-api-key') return null;
  if (!Array.isArray(c.models) || c.models.length === 0) return null;

  const src = c.credentialSource as Record<string, unknown> | undefined;
  let credentialSource: SubscriptionConfig['credentialSource'];
  if (src?.kind === 'raw_text') {
    credentialSource = { kind: 'raw_text' };
  } else if (src?.kind === 'json_field' && typeof src.fieldPath === 'string' && src.fieldPath !== '') {
    credentialSource = { kind: 'json_field', fieldPath: src.fieldPath };
  } else {
    return null;
  }

  const models = (c.models as Array<Record<string, unknown>>)
    .filter((m) => typeof m.id === 'string' && m.id !== '')
    .map((m) => ({
      id: String(m.id),
      ...(typeof m.displayName === 'string' ? { displayName: m.displayName } : {}),
    }));

  if (models.length === 0) return null;

  return {
    credentialPath: c.credentialPath,
    credentialSource,
    baseUrl: c.baseUrl,
    protocol: c.protocol,
    authStyle: c.authStyle,
    models,
  };
}

/**
 * 从一个已启用的插件里取凭据。
 *
 * 每一层失败都返回明确的错误码而不是抛异常 ——
 * 调用方（候选展开）需要区分"插件没启用"（正常，跳过）
 * 与"插件挂了"（要记 plugin_failed 告警）。
 */
export async function loadPluginCredential(
  manifest: PluginManifest,
  config: SubscriptionConfig,
  opts: { homeDir?: string } = {},
): Promise<PluginResult<PluginCredential>> {
  const home = opts.homeDir ?? homedir();

  /**
   * 第一道：路径必须在声明的白名单内。
   *
   * 注意这里校验的是**运行时请求的路径**，不是清单本身 ——
   * 清单可能被别人改过（比如从别处拷来的插件），
   * 所以执行前必须用当前清单的声明再核一次。
   */
  const pathCheck = checkReadablePath(
    config.credentialPath,
    manifest.permissions.readablePaths,
    home,
  );
  if (!pathCheck.ok) {
    return {
      ok: false,
      errorCode: pathCheck.reason === 'escapes_declared_root' ? 'escapes_declared_root' : 'path_not_declared',
      message: `credential path "${config.credentialPath}" is not covered by declared paths`,
    };
  }

  /* 第二道：真正读文件 */
  let raw: string;
  try {
    raw = await readFile(pathCheck.absolutePath, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    /**
     * 文件不存在是**最常见的情况**（用户还没登录那个工具）。
     * 错误信息要能直接指向行动："先登录 Cursor"，
     * 而不是一个 ENOENT 让人去猜。
     */
    return {
      ok: false,
      errorCode: 'read_failed',
      message: code === 'ENOENT'
        ? `credential file not found: ${pathCheck.absolutePath} (the tool may not be logged in)`
        : `failed to read credential: ${code}`,
    };
  }

  /* 第三道：按声明的方式取 token */
  let token: string;
  if (config.credentialSource.kind === 'raw_text') {
    token = raw.trim();
  } else {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      /**
       * 按 `a.b.c` 的路径逐层取值。
       *
       * 只支持点分隔的字段路径，不支持数组下标 ——
       * 支持数组就要解释语法，而语法的复杂度会变成攻击面。
       * 目前见过的凭据文件都是扁平或一层嵌套的。
       */
      let cur: unknown = parsed;
      for (const part of config.credentialSource.fieldPath.split('.')) {
        if (cur === null || typeof cur !== 'object') { cur = undefined; break; }
        cur = (cur as Record<string, unknown>)[part];
      }
      if (typeof cur !== 'string' || cur === '') {
        return {
          ok: false,
          errorCode: 'credential_parse_failed',
          message: `field "${config.credentialSource.fieldPath}" not found or not a string`,
        };
      }
      token = cur;
    } catch {
      return { ok: false, errorCode: 'credential_parse_failed', message: 'credential file is not valid JSON' };
    }
  }

  if (!token) {
    return { ok: false, errorCode: 'credential_parse_failed', message: 'credential is empty' };
  }

  return {
    ok: true,
    value: { token, sourcePath: pathCheck.absolutePath, readAt: new Date() },
  };
}

/**
 * 把插件包装成一个上游描述（FR-24）。
 *
 * 出站域名必须先在 `allowedOutboundHosts` 里 —— 这是"读了 token 再发到外部"
 * 这条窃取链的断点。**校验放在这里而不是发请求时**：
 * 早一步拦住，连 URL 对象都不会被构造出来。
 */
export function toPluginUpstream(
  manifest: PluginManifest,
  config: SubscriptionConfig,
): PluginResult<PluginUpstream> {
  let host: string;
  try {
    host = new URL(config.baseUrl).hostname;
  } catch {
    return { ok: false, errorCode: 'host_not_allowed', message: 'baseUrl is not a valid URL' };
  }

  const hostCheck = checkOutboundHost(host, manifest.permissions.allowedOutboundHosts);
  if (!hostCheck.ok) {
    return {
      ok: false,
      errorCode: 'host_not_allowed',
      message: `outbound host "${host}" is not in allowedOutboundHosts`,
    };
  }

  return {
    ok: true,
    value: {
      pluginId: manifest.id,
      baseUrl: config.baseUrl,
      protocol: config.protocol,
      authStyle: config.authStyle,
      models: config.models.map((m) => ({
        id: m.id,
        displayName: m.displayName ?? m.id,
        pluginId: manifest.id,
      })),
    },
  };
}

/**
 * 安全地执行一段插件逻辑（FR-25：故障不扩散）。
 *
 * 这个包装器存在的唯一理由：插件抛出的任何异常都必须被**就地**吞掉，
 * 变成一个"该插件不可用"的结果。因为候选展开是在请求热路径上，
 * 一个插件的 bug 不能变成"所有请求 500"。
 *
 * 注意 `Error` 的 message 会被记录，但**不原样返回给客户端** ——
 * 插件可能在 message 里拼进了 token（那是最容易的调试习惯）。
 */
export async function runPluginSafely<T>(
  pluginId: string,
  fn: () => Promise<PluginResult<T>>,
  onError: (e: { pluginId: string; message: string }) => void,
): Promise<PluginResult<T>> {
  try {
    return await fn();
  } catch (err) {
    const message = (err as Error).message ?? 'unknown plugin error';
    onError({ pluginId, message });
    return {
      ok: false,
      errorCode: 'plugin_failed',
      message: 'plugin execution failed; see server logs',
    };
  }
}
