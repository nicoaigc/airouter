/**
 * 插件账户的投递桥（D-31）。
 *
 * ── 为什么需要一层"桥"而不是在 chat-routes 里直接 if ──
 * 只有**一个**判断要写对，但它有四条调用路径（OpenAI 非流式 / OpenAI 流式 /
 * Anthropic 非流式 / Anthropic 流式）。四份 `if (c.pluginProvider)` 里，
 * 迟早有一份忘了传 fetch，于是那条路径会拿插件的 token 去直连普通上游 ——
 * 表现出来是 401，而熔断会把它记成"鉴权失败，冻结 1 小时"。
 *
 * 所以这里只暴露**一样东西**：一个已经绑好 access token 的 `fetch`。
 * 调用方把它塞进已有的 `fetchImpl` 注入点，别的都不用管 ——
 * `deliver` / `openStream` 的超时、重试、状态码、响应限长全部照常生效。
 *
 * ── 失败语义 ──
 * 未登录 / 续期失败 / 插件 loader 报错，都映射成 `kind` 而不是抛异常。
 * 调用方按普通失败处理（记一次失败、换下一个候选），但这些 kind
 * **禁止**记进熔断 —— 它们不是"这个 Key 坏了"，而是"这个插件没登录"，
 * 冻结它只会让使用者登录完还要等一小时。
 */
import type { Database } from '@airouter/storage';
import {
  preparePluginDispatch,
  type CredentialStorePort,
  type RuntimePluginRegistry,
  type RuntimeFetch,
} from '@airouter/plugins';

/**
 * 判定"插件本地失败"的语义定义在 plugins 包（runtime-dispatch.ts），
 * 这里只转发 —— 否则 api 层会有一份副本，而副本迟早与 plugins 不同步。
 */
export { isPluginLocalFailure, PLUGIN_LOCAL_FAILURE_KINDS } from '@airouter/plugins';
import { pluginSlotContext } from './plugin-slot-context';
import {
  DEFAULT_PLUGIN_SLOT,
  getPluginCredential,
  setPluginCredential,
} from '@airouter/storage';

/**
 * 把 storage 的凭据 repo 包成 plugins 包认识的端口。
 *
 * `save` 里 refreshToken 传 null 时**保留旧值** —— 与 setPluginCredential 的
 * 语义一致。插件续期常常不返回新的 refresh，清空会让下一次过期无法续期。
 *
 * D-37：`slot` 在**工厂这里**绑定，而不是扩展 `CredentialStorePort` 的
 * 方法签名。理由：plugins 包不该知道"账号槽位"这个存储概念，
 * 而投递时一次请求只可能属于一个账户。绑成闭包后，
 * `preparePluginDispatch` 及其全部调用点、测试替身都一行不用改。
 */
export function credentialStoreOf(
  db: Database,
  slot: string = DEFAULT_PLUGIN_SLOT,
): CredentialStorePort {
  return {
    get: async (pluginId, provider) => {
      const c = await getPluginCredential(db, pluginId, provider, slot);
      if (!c) return null;
      return {
        accessToken: c.accessToken,
        refreshToken: c.refreshToken,
        expiresAt: c.expiresAt,
        accountId: c.accountId,
        meta: c.meta,
      };
    },
    save: async (pluginId, provider, next) => {
      await setPluginCredential(db, {
        pluginId,
        provider,
        slot,
        accessToken: next.accessToken,
        refreshToken: next.refreshToken,
        expiresAt: next.expiresAt,
        accountId: next.accountId,
        meta: next.meta,
      });
    },
  };
}

export interface PluginBridgeDeps {
  db: Database;
  registry: RuntimePluginRegistry;
}

export interface PluginTarget {
  ok: true;
  pluginId: string;
  provider: string;
  /** 本次投递用的凭据槽位（便于日志与测试断言"确实换了账号"） */
  slot: string;
  /**
   * 已绑好凭据的 fetch，直接塞进 `fetchImpl`。
   *
   * ⚠️ 插件的 fetch **可能忽略传入的 URL**（AutoClaw 就是自己按
   * `homeHost + CHAT_PATH` 拼）。这意味着 `allowedOutboundHosts`
   * 只能约束"插件声明了哪些域名"，管不住它实际连哪 —— 这件事在
   * runtime.ts 头注释里已写明，不是这里引入的新问题。
   */
  fetch: RuntimeFetch;
}

export type ResolveResult =
  /** 普通账户：调用方走原有投递，不做任何改变 */
  | { ok: 'passthrough' }
  /** 插件账户但用不了 */
  | { ok: false; kind: string; message: string }
  | PluginTarget;

/**
 * 判断候选是否属于运行时插件，并取出一个可用的 fetch。
 *
 * 返回 `passthrough` 表示这是普通账户。
 */
export async function resolvePluginTarget(
  deps: PluginBridgeDeps,
  c: { pluginProvider?: unknown; pluginSlot?: unknown },
): Promise<ResolveResult> {
  const provider = typeof c.pluginProvider === 'string' ? c.pluginProvider : null;
  if (!provider) return { ok: 'passthrough' };
  const slot = typeof c.pluginSlot === 'string' && c.pluginSlot
    ? c.pluginSlot
    : DEFAULT_PLUGIN_SLOT;

  const found = deps.registry.findByProvider(provider);
  if (!found) {
    return {
      ok: false,
      kind: 'plugin_not_loaded',
      message:
        `account belongs to runtime plugin provider "${provider}" but no loaded plugin declares it ` +
        '(enable the plugin and restart)',
    };
  }

  /** 续期时插件也可能调 client.auth.set 回写，那个路径同样要认得账号 */
  const prepared = await pluginSlotContext.run(slot, () => preparePluginDispatch({
    store: credentialStoreOf(deps.db, slot),
    plugin: found.plugin,
    pluginId: found.entry.id,
    provider,
  }));

  if (!prepared.ok) {
    return { ok: false, kind: prepared.kind, message: prepared.reason };
  }

  /**
   * `preparePluginDispatch` 已经解决了"取凭据 / 续期 / loader"三件事，
   * 这里只把它的 fetch 交出去。上游函数（deliver / openStream）由调用方选。
   */
  return {
    ok: true,
    pluginId: found.entry.id,
    provider,
    slot,
    fetch: prepared.fetch,
  };
}

/** 候选要交给 bridge 看的部分（避免引入整个 ExpandedCandidate 类型） */
interface PluginCandidate {
  pluginProvider?: unknown;
  pluginSlot?: unknown;
}

/**
 * 数据面用的"一步到位"入口：解析插件目标，或者给出一个可读的失败。
 *
 * ── 为什么把它做成一个函数而不是让调用点自己 if ──
 * 四条路径（OpenAI / Anthropic × 流式 / 非流式）各写一遍
 * `resolvePluginTarget` + 判类型 + 取 fetch，四份里迟早有一份漏了
 * `ok === false` 分支 —— 而漏掉的表现是"插件账户被当成普通账户投递"，
 * 拿一份过期的 Key 行去请求，得到 401，再被熔断冻 1 小时。
 *
 * 返回 `{ fetch: null }` 表示普通账户（调用方照原逻辑走）。
 */
export async function pluginFetchFor(
  deps: PluginBridgeDeps,
  c: PluginCandidate,
): Promise<
  | { ok: true; fetch: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | null }
  | { ok: false; kind: string; reason: string }
> {
  const r = await resolvePluginTarget(deps, c);
  if (r.ok === 'passthrough') return { ok: true, fetch: null };
  if (r.ok === false) return { ok: false, kind: r.kind, reason: r.message };
  return { ok: true, fetch: r.fetch };
}
