/**
 * 模型目录相关的响应形状（FR-27/28）。
 *
 * ── 为什么从 `client.ts` 搬出来（D-49）──
 * `client.ts` 撞到 800 行门禁。拆的方式跟着**已有的先例**走：
 * `marketplace-types.ts` / `plugin-auth-types.ts` 都是这么来的 ——
 * 只搬类型、不搬 `request` 调用，因为那些调用要用 `client.ts` 里的
 * `request`，反过来 import 会成环。
 *
 * 这一组的共同点是"只被目录页与路由页消费"，与请求层的耦合为零，
 * 所以是最安全的一块。
 */

/* ── 模型目录（FR-27/28）── */

export interface CatalogRowView {
  catalogPk: string;
  accountPk: string;
  realModel: string;
  displayName: string;
  source: string;
  status: string;
  lastSeenAt: string;
  accountName?: string;
}

/**
 * `bindable=1` 的返回行。
 *
 * 与 `CatalogRowView` 分开而不是复用它 —— 服务端这一支只 select 三列
 * （realModel / displayName / source），没有 catalogPk / status / lastSeenAt。
 * 硬套成同一个类型会让 TS 认为那些字段一定存在，读到 `undefined` 也不报错。
 */
export interface BindableModelView {
  realModel: string;
  displayName: string;
  source: string;
}

/** refresh 的 results 元素形状不统一：前置失败分支缺 added/conflicts/latencyMs，故全部可选。 */
export interface CatalogRefreshItem {
  accountPk: string;
  accountName?: string;
  ok: boolean;
  /** 纯人工目录（如火山）被有意跳过，不算成功也不算失败。 */
  skipped?: boolean;
  added?: number;
  unavailable?: number;
  unchanged?: number;
  conflicts?: string[];
  errorCode?: string | null;
  message?: string | null;
  latencyMs?: number;
  runPk?: string | null;
}

export interface CatalogRefreshResponse {
  results: CatalogRefreshItem[];
  summary: { total: number; ok: number; skipped: number; failed: number };
}

export interface SyncRunView {
  runPk: string;
  accountPk: string;
  startedAt: string;
  endedAt: string | null;
  result: string;
  added: number;
  unavailable: number;
  unchanged: number;
  errorCode: string | null;
}
