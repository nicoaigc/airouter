/**
 * 插件账户的模型清单（D-45）。
 *
 * ── 为什么插件账户不能走 `/v1/models` ──
 * 目录刷新原先对所有账户一视同仁：拿 `base_url` 拼 `/v1/models` 发 HTTP 请求。
 * 这对普通供应商账户成立，对**插件账户**必然 404：
 *
 * ```text
 * 我的 MiniMax 国内号
 *   openaiBaseUrl = https://account.minimax.cn    ← 账户站点，不是 API 端点
 *   /v1/models → 404
 * ```
 *
 * 那个地址是安装器从清单的 `allowedOutboundHosts[0]` 推出来的**占位值**
 * （`plugin-account-routes.ts` 的 `baseUrlOf`）—— 候选展开要求非空
 * `base_url`，但插件真正的数据面地址由插件自己的 `auth.loader()`
 * 在投递时给出，不是这个字段。
 *
 * 所以「刷新全部账户」在插件账户上**每一个都失败**，而失败原因是
 * `http_error` / 404 —— 看起来像上游不支持，实际是问错了对象。
 *
 * ── 插件本来就有模型清单 ──
 * magpie 插件通过 `config({ provider })` 注册 `models`：
 *
 * ```js
 * await inst.config(cfg)
 * cfg.provider['minimax-code'].models   // { 'MiniMax-M3': {...}, ... }
 * ```
 *
 * 这份清单是插件作者维护的、与该通道真正可用的模型一致。它比
 * `/v1/models` 更权威 —— 后者在订阅制通道上通常根本不开放。
 *
 * ── 为什么不调用 `provider.models(provider, { auth })` ──
 * 那是个 async 钩子，内部会拿 access token 去问上游的私有端点
 * （minimax 是 `/mavis/api/v1/models`）。调它等于在目录刷新这条路径上
 * 引入一次带凭据的外部请求，而 NFR-19 明确要求目录拉取不得进入热路径、
 * 且刷新必须能用「本次是否有凭证」以外的信息工作。
 * 静态清单已经够用：它的作用是把「这个账户能用哪些模型」告诉选路，
 * 而"此刻上游是否新增了一个模型"不是本功能的目标（那是 Q-16 的自动刷新周期）。
 */

/**
 * 从插件实例取出某 provider 声明的模型 id。
 *
 * ── 为什么这里要吃掉所有异常 ──
 * `config()` 是插件代码，可能抛、可能改了形状、可能根本不存在。
 * 目录刷新不该因为一个插件的 `config()` 写坏了就整批失败 ——
 * 调用方拿到空数组时会给出明确原因（见 `plugin_models_unavailable`）。
 *
 * ── 为什么传 entry 而不是自己去 import ──
 * 插件代码已经由热加载器 `import()` 进进程了（D-38），这里再 import 一次
 * 会拿到同一个模块实例（ESM 缓存），但**配置不会重跑**。
 * 复用内存里那份 `perProvider` 实例既省一次初始化，也保证
 * 与登录、投递用的是同一份插件状态。
 */
export interface PluginModelSource {
  /** 已加载的插件实例，按 provider 分开（D-31） */
  instanceFor?: (provider: string) => { config?: (cfg: PluginConfigTarget) => void | Promise<void> } | null;
}

/** `config()` 的接收对象。只声明我们读的那一格 */
export interface PluginConfigTarget {
  provider?: Record<string, { models?: Record<string, unknown> }>;
  [k: string]: unknown;
}

/**
 * 取一个 provider 的模型 id 列表。
 *
 * 返回空数组表示「拿不到」—— 可能是 `config()` 没注册 `models`、
 * 也可能插件没有 `config`。两种情况调用方都要如实报原因，
 * **不能**当成"这个账户没有模型"写进目录（那会把已有行标成 unavailable，
 * 让使用者以为模型下线了）。
 */
export async function modelsFromPlugin(
  source: PluginModelSource,
  provider: string,
): Promise<string[]> {
  const inst = source.instanceFor?.(provider);
  if (!inst || typeof inst.config !== 'function') return [];

  const cfg: PluginConfigTarget = { provider: {} };
  try {
    await inst.config(cfg);
  } catch {
    return [];
  }

  const models = cfg.provider?.[provider]?.models;
  if (!models || typeof models !== 'object') return [];

  return Object.keys(models).filter((id) => typeof id === 'string' && id.trim().length > 0).sort();
}
