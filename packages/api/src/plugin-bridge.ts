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

/**
 * 插件账户**非流式**投递的超时（D-62）。
 *
 * ── 为什么要单独一档，而不是沿用 deliver 的 30s ──
 * 普通供应商的一次请求 = 一次 HTTP 往返，30s 足够。而运行时插件的 fetch
 * 是一个**协议适配器**：它收到一次 `/chat/completions`，内部可能要串行跑
 * 好几步真实请求。catpaw 就是 round → event → turn(SSE) 三步，实测一次
 * 正常回答 14–21s，跟着上游负载浮动；30s 的宿主信号一收紧，turn 还没吐
 * 首帧就被切断，插件把本地 AbortError 包成 502（见 catpaw failResponse），
 * 宿主再当上游 5xx 记熔断 —— 一次正常的慢回答被放大成"这个 Key 坏了一小时"。
 *
 * 取 300s：与流式路径的首块超时（`stream.ts` 的
 * `DEFAULT_FIRST_CHUNK_TIMEOUT_MS`）同一口径。否则同一插件
 * `stream:true` 能过、`stream:false` 必挂，排查时会怀疑是协议问题而不是超时。
 *
 * 只作用于**插件账户**：普通供应商继续用 30s，避免一个真挂掉的上游要等
 * 5 分钟才被判失败。另外 deliver 的 `retryBudgetMs`（45s）保持不变 ——
 * 多步协议重试会重新走一遍 round/event/turn、另起一个 conversation，
 * 没有意义；预算挡住第二次尝试正是我们想要的。
 */
export const PLUGIN_DELIVERY_TIMEOUT_MS = 300_000;

import { bindResponsesChannel } from './plugin-responses-bridge';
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
  /**
   * 这些插件的数据面说 OpenAI **Responses**（D-58），投递时要桥接。
   *
   * 由配置显式给出（`RESPONSES_PLUGINS`），不自动探测：说 Responses 的通道
   * 其 baseURL 未必带 `responses` 字样（AStudio 就是 `/model-gateway/v1`），
   * 按形状猜必然误判，而误判会把一条正常 chat 通道改坏。
   * 省略 = 一个都不桥接，行为与改动前完全一致。
   */
  responsesChannels?: ReadonlySet<string>;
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
   *
   * D-57：loader 同时给出了 `baseUrl`，那是插件真正的数据面地址。
   * 账户表里的 `openai_base_url` 只是安装器从 `allowedOutboundHosts[0]`
   * 推出来的占位值（见 catalog/plugin-models.ts 头注释），过去四条投递
   * 路径全都拿它拼 URL —— AutoClaw 之类"忽略 URL 自己拼"的插件侥幸没事，
   * CodeArts 这种会校验并签名 URL 的插件则直接 400。
   * 所以在这里把请求地址改写到 loader 声明的地址，一次覆盖四条路径。
   */
  /**
   * ── 顺序有意义：先改 URL，再上 Responses 桥（D-58）──
   *
   * `bindPluginBaseUrl` 负责把请求落到 loader 声明的真实 host + 前缀
   * （D-57）；Responses 桥接再在这个**已经正确**的地址上把末段
   * `/chat/completions` 换成 `/responses`。反过来先换路径的话，
   * 后续 URL 改写会把末段重新拼回 `/chat/completions`，桥接等于没做。
   */
  const withBase = bindPluginBaseUrl({
    loaderBaseUrl: prepared.baseUrl,
    allowedHosts: found.entry.manifest?.permissions?.allowedOutboundHosts ?? [],
    fetch: prepared.fetch,
  });

  return {
    ok: true,
    pluginId: found.entry.id,
    provider,
    slot,
    fetch: deps.responsesChannels?.has(found.entry.id)
      ? bindResponsesChannel(withBase)
      : withBase,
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

/**
 * 把网关拼好的请求地址改写成插件 loader 声明的真实地址（D-57）。
 *
 * ── 为什么必须连 path 一起改 ──
 * `deliver` 固定按 `/v1/chat/completions` 拼路径，账户表的占位 baseUrl
 * 通常没有路径。而插件 loader 给的 baseURL 可能自带前缀：
 *
 *   CodeArts  https://snap-access.cn-north-4.myhuaweicloud.com/api/v2
 *   豆包      https://doubao-work.invalid/v1
 *   AutoClaw  https://autoglm-api.autoglm.ai
 *
 * 期望落点分别是 `/api/v2/chat/completions`、`/v1/chat/completions`、
 * `/v1/chat/completions`。只换 host 会得到 `/api/v2/v1/chat/completions`，
 * 上游照样 404；只换路径却留着占位 host，则被插件的签名白名单拒绝。
 *
 * 规则：baseURL 带路径前缀时，去掉业务路径里网关自己加的 `/v1`，
 * 再把前缀接上。前缀恰好是 `/v1` 时结果与原路径相同，等价于不改写路径。
 *
 * 解析失败一律原样返回 —— 一个格式不合法的 loader baseURL 不该让请求
 * 变成必失败，退回旧行为至少不会让本来能用的插件突然全挂。
 */
export function rewritePluginUrl(loaderBaseUrl: string, original: string): string {
  let target: URL;
  let url: URL;
  try {
    target = new URL(loaderBaseUrl);
    url = new URL(original);
  } catch {
    return original;
  }
  const prefix = target.pathname.replace(/\/+$/, '');
  const originalPath = url.pathname;
  const rest = originalPath.startsWith('/v1/')
    ? originalPath.slice(3)
    : originalPath === '/v1'
      ? ''
      : originalPath;
  url.protocol = target.protocol;
  url.host = target.host;
  url.pathname = prefix && prefix !== '/' ? prefix + rest : originalPath;
  return url.toString();
}

/**
 * 给插件 fetch 套一层 URL 改写。
 *
 * 只处理 string / URL 形态的第一个参数：四条数据面路径都用
 * `fetch(urlString, init)` 调用；万一将来有人传 `Request`，原样透传，
 * 不去动 Request 的 body 流（重建 Request 会引入 duplex 问题）。
 *
 * loader 声明的 host 必须仍在清单白名单内才改写。否则保持旧行为并留一条
 * warn：改写本身不能变成"插件可以把请求引到未声明域名"的新口子，
 * 而直接判失败又会让原本能用的插件突然全挂。
 */
export function bindPluginBaseUrl(opts: {
  loaderBaseUrl: string | undefined;
  allowedHosts: string[];
  fetch: RuntimeFetch;
}): RuntimeFetch {
  const { loaderBaseUrl, allowedHosts, fetch } = opts;
  if (!loaderBaseUrl) return fetch;
  let host: string;
  try {
    host = new URL(loaderBaseUrl).hostname;
  } catch {
    return fetch;
  }
  if (allowedHosts.length > 0 && !allowedHosts.includes(host)) {
    console.warn('[plugin-bridge] loader baseURL host is not in allowedOutboundHosts; keep the account baseUrl', {
      host,
    });
    return fetch;
  }
  return (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) return fetch(input, init);
    return fetch(rewritePluginUrl(loaderBaseUrl, input.toString()), init);
  };
}
