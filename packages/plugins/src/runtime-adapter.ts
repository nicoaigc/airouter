/**
 * 运行时插件的投递适配（D-30）。
 *
 * ── 这个文件解决什么问题 ──
 * `runtime.ts` 把插件加载进来之后，插件通过 `loader(getAuth)` 交出一个
 * **自定义 fetch**。数据面投递时要用它，而不是网关自己的 `prepareSecureDispatcher`。
 *
 * 但这里有一个**必须先想清楚的冲突**：
 *
 *   网关自己的 deliver 有一整套出站防护（SSRF 校验、DNS pinning、
 *   超时、重试、响应限长）；插件的 fetch 是它自己实现的，
 *   可能什么都不做 —— magpie 的 AutoClaw 插件就是直接 `fetch(host + path)`。
 *
 * 如果我们把插件 fetch 直接塞给 `deliver`，就会**绕过全部出站防护**。
 * 那不是放宽，那是拆掉。
 *
 * ── 折中：把插件 fetch 当作「传输层」，防护留在我们自己这层 ──
 * 做法是让 `deliver` 仍然做：
 *   - 出站 URL 校验（`checkUpstreamUrl`）
 *   - 超时（`AbortSignal.timeout`）
 *   - 状态码归一化、响应限长
 * 而把"实际发字节"这一步交给插件的 fetch：
 *
 *   deliver({ baseUrl, path, ..., fetchImpl: pluginFetch })
 *
 * `fetchImpl` 本来就是为测试注入设计的，形状完全吻合
 * （`(url, init) => Promise<Response>`）。复用它而不是新开一条投递路径，
 * 好处是**超时/重试/状态码处理全部自动继承**，不会出现"插件路径的行为
 * 和普通路径不一样"这种最难查的分裂。
 *
 * ── 一处无法自动继承的东西：DNS pinning ──
 * `deliver` 的 DNS pinning 靠 `dispatcher` 实现，而 dispatcher 是 undici
 * 的概念，插件的 fetch 未必走 undici。所以对运行时插件，
 * **我们只能保证 URL 级校验，不能保证 IP 钉死**。这是明确的残余风险：
 * 插件声明了 `api.example.com`，我们就信它连的是那个域名解析出的 IP。
 *
 * 这与 `allowedOutboundHosts` 的定位一致 —— 白名单约束的是"连哪个域名"，
 * 不是"连哪个 IP"。想做到 IP 钉死，只能在插件侧实现，我们无能为力。
 */
import type { UpstreamResult } from '@airouter/upstream';
import { deliver, type DeliveryOptions } from '@airouter/upstream';
import type { LoadedRuntimePlugin, RuntimeAuth } from './runtime';

/** 运行时插件的凭据读取器（由持久层提供） */
export type AuthGetter = () => Promise<RuntimeAuth | undefined>;

export interface RuntimeDispatchDeps {
  plugin: LoadedRuntimePlugin;
  /**
   * 目标 provider（D-31）。决定用哪个工厂实例的 loader。
   *
   * 不传时退回 `plugin.instance`（第一个工厂）—— 只为兼容单 provider 的
   * 老调用点；多 provider 插件必须传，否则国内版的请求会被发到国际版 host。
   */
  provider?: string;
  getAuth: AuthGetter;
  /** 测试注入：替代真实 deliver（真实场景不传） */
  deliverImpl?: typeof deliver;
}

export interface RuntimeDispatcher {
  /** 该插件声明的 baseURL（loader 返回的，可能为 undefined） */
  baseUrl: string | undefined;
  /**
   * 插件交出的 fetch（已绑好 access token）。
   *
   * 暴露它而不是只给一个 `send`：数据面的流式与非流式走的是**不同**的
   * 上游函数（`deliver` / `openStream`），共用一个 send 会强制其中之一
   * 走错路径。交出 fetch，让调用方自己选上游函数 ——
   * 超时/重试/状态码处理仍各自保留，不会因为插件而分裂。
   */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** 走插件 fetch 的一次投递（非流式便捷入口） */
  send: (opts: Omit<DeliveryOptions, 'fetchImpl'>) => Promise<UpstreamResult>;
}

export type PrepareResult =
  | { ok: true; dispatcher: RuntimeDispatcher }
  | { ok: false; reason: string };

/**
 * API-key 型插件的最小传输层（D-58）。
 *
 * 只做一件事：把 `Authorization: Bearer <key>` 放进请求头，然后交给真正的
 * `fetch`。**不拼 URL、不设超时、不改 body** —— 这些都还在 `deliver` 手里，
 * 所以出站 URL 校验与超时不会因为插件"只会给 key"而失效。
 *
 * 为什么要删掉调用方已有的鉴权头：`deliver` 会按账户配置先写一份
 * `Authorization`（占位 token 或空串），插件声明的 key 必须**顶掉**它。
 * 不删的话头里会有两份（`Headers` 允许同名追加用逗号拼接），
 * 上游看到 `Bearer , Bearer <key>` 直接 401。
 */
function makeApiKeyFetch(apiKey: string) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input : null;
    const headers = new Headers(init?.headers ?? req?.headers);
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.set('Authorization', `Bearer ${apiKey}`);
    return fetch(input, { ...(init ?? {}), headers });
  };
}

/**
 * 准备一个运行时插件的投递器。
 *
 * 每次调用都会重新 `loader(getAuth)` —— 因为 access token 会轮换，
 * 而插件把 token 封在它返回的 fetch 闭包里。缓存的结果会在 token
 * 过期后静默失效（表现为请求莫名 401），这个代价比多调一次 loader 大得多。
 *
 * 注：如果将来发现 loader 本身很贵（有些插件会在这里查余额），
 * 可以按 `expires` 做缓存 —— 但那需要先确认插件如实返回了过期时间。
 */
export async function prepareRuntimeDispatcher(
  deps: RuntimeDispatchDeps,
): Promise<PrepareResult> {
  const inst = deps.provider
    ? deps.plugin.perProvider.get(deps.provider) ?? null
    : deps.plugin.instance;
  if (!inst) {
    return {
      ok: false,
      reason: `plugin has no instance for provider "${deps.provider}"`,
    };
  }
  const authApi = inst.auth;
  if (!authApi) return { ok: false, reason: 'plugin_exposes_no_auth' };
  if (typeof authApi.loader !== 'function') {
    return { ok: false, reason: 'plugin_auth_has_no_loader' };
  }

  let loaded: {
    baseURL?: string;
    apiKey?: string;
    fetch?: (i: string | URL | Request, init?: RequestInit) => Promise<Response>;
  };
  try {
    loaded = await authApi.loader(deps.getAuth);
  } catch (err) {
    return { ok: false, reason: `loader_failed: ${(err as Error).message}` };
  }

  if (!loaded || typeof loaded !== 'object') {
    return { ok: false, reason: 'loader_returned_non_object' };
  }

  /**
   * ── 只有 `apiKey`、没有 `fetch` 的插件（D-58）──
   *
   * magpie 的 loader 契约允许两种返回：
   *   · `{ baseURL, fetch }`  —— 插件自己发字节（改写头/体、多 host 重试）
   *   · `{ baseURL, apiKey }` —— 纯 API-key 型，由 agent 内核直接带
   *     `Authorization: Bearer <apiKey>` 去请求（astudio 就是这种）
   *
   * 宿主此前只认 `fetch`，缺了就报 `loader_returned_no_fetch`。
   * 对 `apiKey` 型插件这等于"永远加载不出可用投递器"，无论登录多成功。
   *
   * 补一个**最小 fetch**：只负责把 key 放进 `Authorization`，
   * 其余（URL 拼接、超时、状态码归一化、响应限长）仍由 `deliver` 做 ——
   * 所以这里不是在绕过出站防护，只是把"带哪种鉴权头"这件事交还给插件声明。
   * 协议层（chat/completions vs responses）不在这里翻译，见下方注释。
   */
  const pluginFetch =
    typeof loaded.fetch === 'function'
      ? loaded.fetch
      : typeof loaded.apiKey === 'string' && loaded.apiKey.length > 0
        ? makeApiKeyFetch(loaded.apiKey)
        : null;

  if (!pluginFetch) {
    return { ok: false, reason: 'loader_returned_no_fetch' };
  }

  const doDeliver = deps.deliverImpl ?? deliver;

  return {
    ok: true,
    dispatcher: {
      baseUrl: loaded.baseURL,
      fetch: pluginFetch as never,
      send: (opts) =>
        doDeliver({
          ...opts,
          /**
           * 把插件 fetch 当传输层。
           *
           * 注意 `deliver` 会用 `buildUpstreamUrl(baseUrl, path)` 拼出完整
           * URL 再交给 fetchImpl —— 所以插件 fetch 收到的已是完整地址，
           * 与它自己 `fetch(host + CHAT_PATH)` 的用法一致。
           */
          fetchImpl: pluginFetch as never,
        }),
    },
  };
}

/**
 * 尝试用插件 RPC 刷新凭据。
 *
 * 返回 `undefined` 表示插件没提供 refresh（纯 api-key 型插件），
 * 这不是错误 —— 调用方应当当作"无需刷新"继续。
 */
export async function refreshRuntimeAuth(
  plugin: LoadedRuntimePlugin,
  current: RuntimeAuth,
  provider?: string,
): Promise<RuntimeAuth | undefined> {
  /**
   * 按 provider 取 refresh。不同 provider 的 refresh 端点与 ClientId
   * 通常不同（国际版/国内版是两个 OAuth client），拿错的那个去续期
   * 会得到 invalid_grant —— 而错误信息看起来像"refresh 已失效"，
   * 完全指不到"用错了 client"。
   */
  const inst = provider ? plugin.perProvider.get(provider) ?? null : plugin.instance;
  const fn = inst?.auth?.refresh;
  if (typeof fn !== 'function') return undefined;
  const next = await fn(current);
  if (!next || typeof next !== 'object') return undefined;
  /**
   * 合并不是替换：插件通常只返回 `{ access, refresh, expires }`，
   * 直接替换会把 `accountId` / `device_id` 等辅助字段丢掉 ——
   * 而 AutoClaw 的续期**强依赖** refresh token 里的 device_id claim。
   */
  return { ...current, ...(next as RuntimeAuth) };
}

/**
 * 把刷新失败的真实原因压成一句可落库的短摘要。
 *
 * ── 为什么必须有这个 ──
 * 两个调用点过去都写 `.catch(() => undefined)`：插件抛出的错误被整个吞掉，
 * 日志里只剩「expired ... log in again」。使用者照做重新登录后，若根因是
 * 一次性 refresh token 已被作废（STS5.1806）或下游鉴权客户端用错，
 * 重新登录能解决；若是网络/DNS 不通，重新登录毫无作用却查不出所以然。
 * 错误必须留一句在 reason 里，它已经随 `failureCandidates` 落库。
 *
 * 只取 message 的第一行：上游错误体可能含换行与回显的请求片段。
 * 调用方随后还会过 `redactText`，这里不重复做脱敏。
 */
export function refreshFailureDetail(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const first = raw.split('\n', 1)[0]?.trim() ?? '';
  // 给 " (cause: ...)" 与时间戳前缀留位：整句要在 120 字符内放得下。
  return first.slice(0, 45);
}

/**
 * 凭据过期且续不回来的统一文案。带 cause 时缩短前缀，保证整句不超过
 * 落库上限（`capFailureCandidates` 的 120 字符），否则真实原因会被截掉。
 */
export function expiredCredentialReason(
  provider: string,
  expires: number,
  cause?: string,
): string {
  const at = new Date(expires).toISOString();
  if (!cause) {
    return `credential for "${provider}" expired at ${at} and could not be refreshed; log in again`;
  }
  // cause 放在末尾且必须完整；前缀让位到只剩"过期 + 去登录"的指令。
  const head = `"${provider}" credential expired ${at}; log in again`;
  return `${head} (cause: ${cause})`.slice(0, 120);
}
