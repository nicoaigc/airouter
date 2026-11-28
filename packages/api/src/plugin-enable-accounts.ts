/**
 * 启用插件时的账户处理（D-43）。
 *
 * ── 为什么抽出来 ──
 * 这段原本内联在 `plugin-routes.ts` 的启用 handler 里，而那个文件贴着
 * 800 行门禁。抽出来更重要的理由是：它的规则**与授权/加载完全无关**，
 * 却最容易在改授权逻辑时被顺手改坏。
 *
 * ── 核心裁决：运行时插件的账号集合由使用者决定 ──
 * D-37 曾在启用时"每个声明的 provider 各建一条 default 账户"，本意是让
 * 双通道插件（AutoClaw 国内/国际）的两条通道都能进选路。方向对，但做法是
 * **替使用者选通道**：一个声明了「国内 + 国际」的插件（minimax 就是）
 * 启用后立刻多出两条账号，其中一条必然是他不用的，还得手工删掉。
 *
 * 「账号是容器，登录挂在账号上」（D-41）的推论是：**容器由使用者创建**。
 * 该用哪个通道、要建几个，只有他知道。所以：
 *
 *   · 运行时插件：只**刷新**已有账户（插件升级可能换 base_url），一条都不建；
 *   · 零账号时把 `nextAction` 指向「新增账号」，让他在那里选通道；
 *   · 声明式插件：没有"选哪个通道"这个问题（凭据来自本机文件），
 *     自动建一条仍然是对的，与旧行为逐字一致。
 */
import { addExternalKey, changeSupplierStatus, createSupplier, listSuppliers, patchSupplier } from '@airouter/admin';
import {
  DEFAULT_PLUGIN_SLOT,
  listAccountKeys,
  setAccountPluginProvider,
  setAccountPluginSlot,
  type Database,
} from '@airouter/storage';

export interface EnableAccountInput {
  db: Database;
  pluginId: string;
  providerType: string;
  /** 是否为可执行（运行时）插件 */
  isRuntime: boolean;
  /** 该插件协议对应的上游地址与鉴权风格 */
  baseUrl: string;
  protocol: 'openai_chat' | 'anthropic_messages';
  authStyle: 'bearer' | 'x-api-key';
  /** 声明式插件从本机文件读到的 token */
  token: string;
}

export interface EnableAccountResult {
  /** 本次启用后该插件名下是否**确实存在**账户 */
  hasAccounts: boolean;
  /** 第一个账户的 pk（无账户时为空串），供失败回滚用 */
  accountPk: string;
}

/**
 * 启用时刷新/创建账户。
 *
 * 运行时插件**绝不新建** —— 那是 D-37 的旧行为，已由 D-43 废止。
 */
export async function prepareEnableAccounts(input: EnableAccountInput): Promise<EnableAccountResult> {
  const { db, pluginId, providerType, isRuntime, baseUrl, protocol, authStyle, token } = input;

  const suppliers = await listSuppliers(db);
  const runtimeOwned = suppliers.filter((s) => s.providerType === providerType);

  /**
   * 运行时插件：遍历**已有账户**（同通道可能有多个），逐个刷新。
   * 声明式插件：`[null]` 走单账户分支，与旧行为一致。
   *
   * 早先这里按"声明的 provider 各一条 default 账户"展开，再由 `existing`
   * 查找决定复用还是新建。问题在于那个查找只认 `default` 槽位，而使用者
   * 新增的账号槽位是随机 id —— 于是启用会**另建一条 default 账户**，
   * 与他刚建的那条并存：同一个通道两条账号，一条登录过、另一条永远待登录。
   */
  const channels: Array<string | null> = isRuntime
    ? runtimeOwned.map((s) => s.pluginProvider)
    : [null];

  let accountPk = '';
  for (const channel of channels) {
    /** 运行时按账户匹配（同通道多账号）；声明式按 providerType 单账户匹配 */
    const existing = isRuntime
      ? runtimeOwned.find((s) => s.pluginProvider === channel) ?? null
      : suppliers.find((s) => s.providerType === providerType) ?? null;

    let pk: string;
    if (existing) {
      pk = existing.accountPk;
      /**
       * 复用时刷新 base_url 与状态 —— 插件可能升级后换了地址。
       * 但**不动 Key**：token 可能仍然有效，重写一遍若读取失败会把原本能用的 Key 清掉。
       *
       * ── `status` 必须走 `changeSupplierStatus`，不能塞进 patchSupplier（D-66）──
       *
       * `accountPatch = accountInput.omit({ status: true }).partial()` ——
       * `status` 被 schema **明确剔除**（启停是独立端点，见 `changeSupplierStatus`
       * 的注释：它直接改变选路候选集合，不该被"顺手改个名字"连带改掉）。
       *
       * 于是旧写法 `patchSupplier(db, pk, { ..., status: 'active' })` 里的 status
       * 被 zod 静默剥掉，一个字节都没写，也不报错。症状是：
       * **插件启用着、账号登录着、供应商却是停用** —— 选路时整批跳过，
       * 而界面上两处显示互相矛盾，无从判断该信哪个。
       *
       * 这类"字段被 schema 丢掉"的错最难发现，因为调用点看上去完全正确。
       */
      await patchSupplier(db, pk, {
        openaiBaseUrl: protocol === 'openai_chat' ? baseUrl : null,
        anthropicBaseUrl: protocol === 'anthropic_messages' ? baseUrl : null,
      });
      /** 启用一个插件，就意味着它的账号应当可被选路 —— 显式置回 active */
      if (existing.status !== 'active') {
        await changeSupplierStatus(db, pk, { status: 'active' });
      }
    } else {
      /**
       * 只可能是声明式插件：运行时插件的 channels 全部来自 `runtimeOwned`，
       * 必然能匹配上（也就不会有"新建"）。
       */
      const created = await createSupplier(db, {
        name: `plugin:${pluginId}`,
        providerType,
        ...(protocol === 'openai_chat' ? { openaiBaseUrl: baseUrl } : {}),
        ...(protocol === 'anthropic_messages' ? { anthropicBaseUrl: baseUrl } : {}),
        ...(authStyle === 'x-api-key' ? { anthropicAuthStyle: 'x-api-key' } : {}),
      });
      pk = created.accountPk;
    }

    /**
     * 写 Key，**只在没有可用 Key 时写**。
     * 每次启用都追加会让同一个 token 堆成多份 Key，而选路会把它当成
     * 多个独立候选（同一个账户被尝试多次）。
     * 用 `addExternalKey` 而不是 `addKey`：后者有人手输入的最短长度校验，
     * 而插件 token 的长度由外部供应商决定，我们无权要求。
     */
    const keys = await listAccountKeys(db, pk);
    if (!keys.some((k) => k.status === 'active')) {
      await addExternalKey(db, pk, token, 'plugin credential');
    }

    /**
     * 不写 `plugin_provider` 的插件账户会退化成普通账户：拿占位 token
     * 直连 host 得到 401，再被熔断冻结 1 小时 —— 症状是"登录了也没用"。
     * 老账户的 `plugin_slot` 保持 null（等价 default），不去改动它。
     */
    if (isRuntime && channel) {
      await setAccountPluginProvider(db, pk, channel);
      if (!existing) await setAccountPluginSlot(db, pk, DEFAULT_PLUGIN_SLOT);
    }
    if (!accountPk) accountPk = pk;
  }

  return {
    hasAccounts: isRuntime ? runtimeOwned.length > 0 : accountPk !== '',
    accountPk,
  };
}
