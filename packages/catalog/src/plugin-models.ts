/**
 * 插件账户的模型清单（D-45 → D-69 修订）。
 *
 * ── 为什么不走 `/v1/models`（D-45 保留）──
 * 目录刷新原先对所有账户一视同仁：拿 `base_url` 拼 `/v1/models` 发 HTTP 请求。
 * 这对普通供应商账户成立，对**插件账户**必然 404：
 *
 * ```text
 * 我的 MiniMax 国内号
 *   openaiBaseUrl = https://account.minimax.cn    ← 账户站点，不是 API 端点
 *   /v1/models → 404
 * ```
 *
 * 那个地址是安装器从清单的 `allowedOutboundHosts[0]` 推出来的**占位值** ——
 * 候选展开要求非空 `base_url`，但插件真正的数据面地址由插件自己的 `auth.loader()`
 * 在投递时给出，不是这个字段。所以「刷新全部」在插件账户上每一个都失败，
 * 而失败原因是 `http_error` / 404 —— 看起来像上游不支持，实际是问错了对象。
 *
 * ── D-69：从静态表改为插件的实时能力优先 ──
 * 原实现只读 `config()` 的静态清单，刻意不调 `provider.models()`，理由是
 * "目录刷新不得带凭据外呼"（NFR-19）。代价在 catpaw 上暴露：静态表是写死的
 * 快照，官方 2026-11 上新了 5 个模型、下线了 2 个，而目录一直停在旧表，
 * 界面与桌面端对不上。静态表不过期是**不可能**的 —— 它是快照。
 *
 * 现在改为：`config()` 先给出静态基线，**再**把它作为 `provider.models` 交给
 * 插件的 `models()` 钩子，并传入账户凭据。插件各自用 access token 问自己的
 * 权威端点，在基线上增补/更新（catpaw / minimax / autoclaw / loomy / astudio /
 * codearts 都是这个模式），从而与软件端一致。modelscope 等没有 `models()` 的插件
 * 自动回退到静态基线，行为与 D-45 完全相同。
 *
 * ── 外呼边界（这次推翻 D-45 的代价，必须写清）──
 * 刷新路径现在会带凭据外呼一次/账户。这是**显式架构决策**：使用者点「立即
 * 刷新」或启用插件时本就期望"去问上游现在有什么"，而静态表无法回答这个
 * 问题。约束仍然保留：
 *   · 只走插件自己的 `models()`，不猜 URL、不拼 `/v1/models`
 *   · 凭据由调用方经 `authFor` 端口注入，catalog 不碰存储细节
 *   · 没有凭据就不外呼（未登录的账户拿静态表），避免 401 被熔断误判
 *   · 任何失败都回退静态表，绝不让一次外呼失败把目录清空
 */

/**
 * `config()` 的接收对象。只声明我们读的那一格。
 */
export interface PluginConfigTarget {
  provider?: Record<string, { models?: Record<string, unknown> }>;
  [k: string]: unknown;
}

/**
 * 插件 `models()` 钩子的最小形状（对齐 magpie 的 `provider.models(provider, { auth })`）。
 *
 * 第一个参数是"插件当前 provider 的配置"，我们只填 `models`（静态基线）；
 * 插件在它之上增补后返回新表。返回 `null`/`undefined` 表示插件没有结论，
 * 调用方回退到基线。
 */
export interface PluginModelsHook {
  models?: (
    provider: { models: Record<string, unknown> },
    opts: { auth?: unknown },
  ) => Record<string, unknown> | null | undefined | Promise<Record<string, unknown> | null | undefined>;
}

/** 已加载的插件实例，按 provider 分开（D-31） */
export interface PluginModelInstance extends PluginModelsHook {
  config?: (cfg: PluginConfigTarget) => void | Promise<void>;
  /**
   * 顶层 `provider` 子对象，magpie 契约里 `models` 常挂在这里。
   * `perProvider` 存的是插件工厂的**整个返回值**（runtime.ts 的 `produced`），
   * 所以既有 `inst.models`（autoclaw/minimax 平铺）也有 `inst.provider.models`
   * （catpaw/codearts 嵌一层），两种都要认。
   */
  provider?: PluginModelsHook;
}

export interface PluginModelSource {
  /** 取已加载的插件实例。不自己 import —— 复用内存那份，保证与登录/投递同一状态 */
  instanceFor?: (provider: string) => PluginModelInstance | null;
  /**
   * 取该 provider 的凭据（由 api 层经 storage 读取并转成插件认识的 auth 形状）。
   *
   * ── 为什么是端口而不是 catalog 直接读库 ──
   * credentials 的形状（oauth/api、access/key、refresh、meta 摊平）由登录与
   * 投递两处共同定义，catalog 再拼一份必然漂移。让调用方复用同一个
   * `toRuntimeAuth`，这里只负责"有就传、没有就不外呼"。
   *
   * 返回 `null` / 抛异常 = 未登录：不外呼，直接用静态基线。
   */
  authFor?: (provider: string) => unknown | null | Promise<unknown | null>;
}

/**
 * 取一个 provider 的模型 id 列表。
 *
 * 返回空数组表示「拿不到」—— 调用方要如实报原因，不能当成"这个账户没有模型"
 * 写进目录（那会把已有行标成 unavailable，让使用者以为模型下线了）。
 */
export async function modelsFromPlugin(
  source: PluginModelSource,
  provider: string,
): Promise<string[]> {
  const inst = source.instanceFor?.(provider);
  if (!inst) return [];

  /** 1. 静态基线：`config()` 是插件代码，可能抛、可能没实现，全部吃掉 */
  let baseline: Record<string, unknown> = {};
  if (typeof inst.config === 'function') {
    try {
      const cfg: PluginConfigTarget = { provider: {} };
      await inst.config(cfg);
      const models = cfg.provider?.[provider]?.models;
      if (models && typeof models === 'object') baseline = models;
    } catch {
      /* config() 坏了 ≠ 账户没模型；交回空，调用方明确失败 */
      return [];
    }
  }

  /**
   * 2. 取 `models()` 钩子。两种插件形状都认（见 `PluginModelInstance.provider`）：
   *    平铺的 `inst.models`，或 magpie 契约里嵌一层的 `inst.provider.models`。
   *    都没有（modelscope 等）→ 静态基线就是最终结果，零外呼。
   */
  const models = typeof inst.models === 'function'
    ? inst.models
    : typeof inst.provider?.models === 'function'
      ? inst.provider.models
      : null;
  if (!models) return idsOf(baseline);

  /** 3. 没登录就不外呼：插件拿不到 token 时也只会回退基线，省一次必然 401 的往返 */
  let auth: unknown = null;
  if (typeof source.authFor === 'function') {
    try {
      auth = await source.authFor(provider);
    } catch {
      auth = null;
    }
  }
  if (auth === null || auth === undefined) return idsOf(baseline);

  /** 4. 实时增强：插件自己负责失败回退；这里再兜一层，绝不因外呼失败清空目录 */
  try {
    const live = await models({ models: baseline }, { auth });
    return idsOf(live ?? baseline);
  } catch {
    return idsOf(baseline);
  }
}

function idsOf(models: Record<string, unknown>): string[] {
  return Object.keys(models)
    .filter((id) => typeof id === 'string' && id.trim().length > 0)
    .sort();
}
