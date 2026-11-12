/**
 * 候选展开（FR-10）：把「别名绑定」摊平成「一个 Key 一个候选」。
 *
 * ── 为什么单独成文件 ──
 * 这段逻辑在 OpenAI 入口与 Anthropic 入口各写了一份，几乎逐行相同，
 * 差别只有两个：认证风格的默认值、以及 Anthropic 侧多一个 `protocol` 字段。
 * 两份实现已经开始漂移（一处先过滤 `b.status` 再循环、另一处循环里重复判一次），
 * 而这类漂移的后果是「两条协议看到的候选集不一致」—— 同一个别名从
 * `/v1/chat/completions` 打得到上游、从 `/v1/messages` 打不到，
 * 排查时会怀疑熔断、怀疑配额，唯独不会想到是候选展开写了两遍。
 *
 * 三层过滤（FR-11）必须一起做，缺任何一层都会出现"本该不可用的 Key 被投递"：
 *   1. 绑定 active —— 停用的绑定不该产生候选
 *   2. 账户 active —— 账户停用则整条分支不进入候选
 *   3. Key active —— 停用的 Key 不得被投递（密钥侧还有二次校验，见 pickSecretForDelivery）
 */
import { getAccount, listAccountKeys, listBindings, type Database } from '@airouter/storage';
import type { ExpandedCandidate } from '@airouter/core';

/** 候选的公共部分；调用方按协议补自己需要的字段 */
export type BaseCandidate = Omit<ExpandedCandidate, 'authStyle'> & {
  authStyle: 'bearer' | 'x-api-key';
};

export interface ExpandOptions {
  /** 账户没配认证风格时的默认值（OpenAI 侧 bearer / Anthropic 原生 x-api-key） */
  defaultAuthStyle: 'bearer' | 'x-api-key';
  /**
   * 账户显式配置了认证风格时以配置为准 —— 有些兼容层要求 Bearer，
   * 不能一律按协议默认。传 `undefined` 表示该账户没配。
   */
  pickAuthStyle?: (accountAuthStyle: string | null | undefined) => 'bearer' | 'x-api-key';
  /**
   * 选哪个 baseUrl。返回 `null` 表示该账户**整个跳过**。
   *
   * Anthropic 入口需要它：`anthropicBaseUrl` 有值就走原生（零转换、最保真），
   * 否则退回 `openaiBaseUrl` 并做协议转换；两者都没有时该账户不可用。
   * 不传时用 `openaiBaseUrl`（OpenAI 入口的语义）。
   */
  pickBaseUrl?: (account: { openaiBaseUrl: string | null; anthropicBaseUrl: string | null }) =>
    string | null;
  /**
   * 附加字段，直接摊进候选。
   *
   * 存在的理由：Anthropic 入口要给每个候选标注 `protocol`，
   * 而那是协议层的概念，不该让 openai-only 的调用方也看到这个字段。
   */
  extra?: (account: {
    openaiBaseUrl: string | null;
    anthropicBaseUrl: string | null;
    /** 运行时插件 provider id（D-31）；非插件账户为 null */
    pluginProvider: string | null;
    /** 该账户的插件凭据槽位（D-37）；null 等价 default */
    pluginSlot: string | null;
  }) => Record<string, unknown>;
}

/**
 * 展开某别名的全部活跃候选。
 *
 * 返回空数组是**正常结果**（别名存在但没有任何可用绑定），
 * 调用方必须区分它与"别名不存在"：前者是 404 `no_candidate`，
 * 后者是 404 `model_not_found`，两者的处置建议完全不同。
 */
export async function expandCandidates(
  db: Database,
  alias: string,
  opts: ExpandOptions,
): Promise<Array<BaseCandidate & Record<string, unknown>>> {
  const bindings = (await listBindings(db, alias)).filter((b) => b.status === 'active');
  const out: Array<BaseCandidate & Record<string, unknown>> = [];

  for (const b of bindings) {
    const account = await getAccount(db, b.accountPk);
    // 账户停用 → 整条分支不进入候选（与三层过滤的口径一致）
    if (!account || account.status !== 'active') continue;

    const baseUrl = opts.pickBaseUrl
      ? opts.pickBaseUrl({
          openaiBaseUrl: account.openaiBaseUrl,
          anthropicBaseUrl: account.anthropicBaseUrl,
        })
      : account.openaiBaseUrl;
    /**
     * 没有可用 baseUrl 的账户**整个跳过**，而不是生成一个 baseUrl=null 的候选。
     *
     * 后者会让它进入选路、占掉一个 least_conn/round_robin 名额，
     * 然后在投递时以 `bad_url` 失败 —— 用户看到的是"这个 Key 老失败"，
     * 而真实原因是账户根本没配地址，属于配置错误而非上游故障。
     */
    if (!baseUrl) continue;

    const extra = opts.extra
      ? opts.extra({
          openaiBaseUrl: account.openaiBaseUrl,
          anthropicBaseUrl: account.anthropicBaseUrl,
          pluginProvider: account.pluginProvider,
          pluginSlot: account.pluginSlot,
        })
      : {};

    const keys = (await listAccountKeys(db, b.accountPk)).filter((k) => k.status === 'active');
    for (const k of keys) {
      out.push({
        keyPk: k.keyPk,
        accountPk: b.accountPk,
        accountName: b.accountName,
        realModel: b.realModel,
        baseUrl,
        authStyle: opts.pickAuthStyle
          ? opts.pickAuthStyle(account.anthropicAuthStyle)
          : opts.defaultAuthStyle,
        status: 'active',
        /**
         * 同一账户下的多个 Key 共享绑定优先级：它们是同一个"备选池"，
         * 不应该因为 Key 的插入顺序而被排出不同优先级 ——
         * 否则 least_conn / round_robin 的"同组内"比较就失去意义。
         */
        priority: b.priority,
        /**
         * 运行时插件账户标记（D-31）。数据面靠它决定"走插件 fetch 还是普通投递"。
         *
         * 用账户上的 `pluginProvider` 而不是从 name/providerType 推：
         * 一个插件包可能声明多个 provider（国内版/国际版是两个账号），
         * 从 id 猜会退化成"取第一个"，把国内账号的请求发到国际 host。
         *
         * 非插件账户为 null —— 这是**显式**的 null 而不是缺字段，
         * 让下游 `if (c.pluginProvider)` 这类判断不会把 undefined 与
         * "字段没传"混为一谈。
         */
        pluginProvider: account.pluginProvider ?? null,
        /**
         * 凭据槽位必须跟着候选一路带到数据面（D-37）。
         * 少了这一列，多个账号会在 `pluginFetchFor` 里重新塌回同一份
         * token —— 界面上看着是 N 个账号，投递时其实还是第一个。
         */
        pluginSlot: account.pluginSlot ?? null,
        ...extra,
      });
    }
  }
  return out;
}
