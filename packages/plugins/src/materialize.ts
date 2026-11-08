/**
 * 插件 → 绑定链路的桥接（FR-24）。
 *
 * ── 设计选择：把插件伪装成一个"账户"，而不是在选路里加一条并行分支 ──
 *
 * 直觉做法是在候选展开里加一段 `if (plugin) candidates.push(...)`。
 * 但那样意味着 fallback、熔断、配额、日志、用量统计**全都要为插件
 * 各写一遍**，而它们的行为必须与普通供应商完全一致
 * （PRD FR-24 明确要求"接入既有候选展开 / fallback / 熔断 / 配额链路"）。
 *
 * 所以这里采用另一种做法：插件启用后，**在 accounts 表里建一条
 * `provider_type='plugin:<id>'` 的账户**，Key 存的是从插件读到的 token。
 * 之后它就是一条普通账户，选路逻辑一个字都不用改。
 *
 * 代价与收益：
 *  - 代价：插件停用时要清理对应账户（否则候选还会出现）
 *  - 收益：**零改动复用整条链路**。将来给 fallback 加新特性，
 *    插件自动获得，不需要"别忘了插件那条分支"
 *
 * 第二条收益更值钱：并行的分支迟早会漂移，而这个项目里
 * 已经有足够多的东西需要保持一致了。
 */
import { homedir } from 'node:os';
import type { PluginManifest } from '@airouter/contracts';
import {
  loadPluginCredential,
  readSubscriptionConfig,
  toPluginUpstream,
  type PluginErrorCode,
  type PluginResult,
  type PluginUpstream,
} from './subscription';

/** 插件账户的 providerType 前缀。用于识别哪些账户来自插件 */
export const PLUGIN_PROVIDER_PREFIX = 'plugin:';

export function pluginProviderType(pluginId: string): string {
  return `${PLUGIN_PROVIDER_PREFIX}${pluginId}`;
}

/** 从 providerType 反查插件 id；不是插件账户时返回 null */
export function pluginIdFromProviderType(providerType: string): string | null {
  if (!providerType.startsWith(PLUGIN_PROVIDER_PREFIX)) return null;
  return providerType.slice(PLUGIN_PROVIDER_PREFIX.length) || null;
}

export interface PluginMaterialization {
  pluginId: string;
  /** 要写进 accounts.openai_base_url 的值 */
  baseUrl: string;
  /** 上游协议 → 决定 anthropicBaseUrl 是否填写 */
  protocol: 'openai_chat' | 'anthropic_messages';
  authStyle: 'bearer' | 'x-api-key';
  /** 从插件读到的 token。**只用于写入 Key，绝不进日志** */
  token: string;
  /** 该插件的模型 id 列表（用于生成绑定） */
  modelIds: string[];
}

/**
 * 把一个已启用的插件"实体化"成可写入账户表的描述。
 *
 * 返回明确错误码而不是抛异常 —— 调用方（启用插件的 HTTP handler）
 * 需要把"凭据文件不存在"这类原因如实告诉使用者，而不是 500。
 */
export async function materializePlugin(
  manifest: PluginManifest,
  opts: { homeDir?: string } = {},
): Promise<PluginResult<PluginMaterialization>> {
  const config = readSubscriptionConfig(manifest);
  if (!config) {
    return {
      ok: false,
      errorCode: 'credential_parse_failed',
      message: 'plugin manifest is missing a valid `subscription` config',
    };
  }

  /* 出站域名白名单：这是"读 token 再发到外部"的断点，必须在读凭据之前查 */
  const upstreamCheck = toPluginUpstream(manifest, config);
  if (!upstreamCheck.ok) {
    return { ok: false, errorCode: upstreamCheck.errorCode, message: upstreamCheck.message };
  }

  const upstream: PluginUpstream = upstreamCheck.value;

  /* 读凭据（内含路径白名单校验） */
  const cred = await loadPluginCredential(manifest, config, opts);
  if (!cred.ok) {
    return { ok: false, errorCode: cred.errorCode as PluginErrorCode, message: cred.message };
  }

  return {
    ok: true,
    value: {
      pluginId: manifest.id,
      baseUrl: upstream.baseUrl,
      protocol: upstream.protocol,
      authStyle: upstream.authStyle,
      token: cred.value.token,
      modelIds: upstream.models.map((m) => m.id),
    },
  };
}

/** 默认 home 目录（测试可注入） */
export function defaultHomeDir(): string {
  return homedir();
}
