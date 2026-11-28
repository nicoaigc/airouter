/**
 * 插件卸载的前端类型（D-68）。
 *
 * ── 为什么单独一个文件 ──
 * `client.ts` 贴着 800 行门禁，而卸载结果的字段在 D-68 里从 8 个涨到 13 个
 * （账户处置从"一律停用"变成"默认删 / 可选留"，两种分支各有自己的计数）。
 * 与 `catalog-types.ts` / `plugin-auth-types.ts` 同一个套路。
 *
 * ── 为什么计数字段要分两组 ──
 * `accountsRemoved` 与 `accountsDisabled` 是**互斥**的两种结果，
 * 但相加恰好等于卸载前的账户数。合成一个 "accountsAffected" 会丢掉
 * "到底删了还是留着"这个关键区别 —— 而这一区别决定了使用者
 * 要不要重新配路由。
 */
export interface PluginUninstallResult {
  id: string;
  /** 目录是否真的被删除（幂等：第二次卸载为 false） */
  removed: boolean;
  /** 被**删除**的账户数（默认行为；取消勾选「同时删除账户」时为 0） */
  accountsRemoved: number;
  /** 被**停用**的账户数（取消勾选时 > 0） */
  accountsDisabled: number;
  /** 本次卸载采用的账户处置方式，回显给界面做二次确认 */
  removeAccounts: boolean;
  /** 兼容字段：保留分支下为 true，删除分支下为 false */
  accountDisabled: boolean;
  credentialsCleared: number;
  /** 保留账户时：仍在的绑定数 */
  bindingsKept: number;
  /** 删除账户时：被连带删掉的绑定数 */
  bindingsRemoved: number;
  /** 保留分支 = 前后一致；删除分支 = 没有连带删掉意外的绑定 */
  bindingsUnchanged: boolean;
  codeStillLoaded: boolean;
  requiresRestart: true;
  sessionsDiscarded: number;
  message: string;
}
