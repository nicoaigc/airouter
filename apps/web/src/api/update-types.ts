/**
 * 插件更新检查的契约类型（D-62）。
 *
 * 单独一个文件：`client.ts` 贴着 800 行门禁，且这些类型只被插件页
 * 与安装抽屉用到，独立成文件后组件可以直接引用而不必依赖整个 API 客户端。
 */

/**
 * 检查结论。
 *
 * ── 为什么 `unknown` 必须是一个**独立**结论而不是并入 `up_to_date` ──
 * "取不到上游"与"确认上游一致"的下一步动作完全相反：前者要重试或查网络，
 * 后者可以放心不动。把两者合并会得到"界面显示已是最新、实际从未连上"，
 * 而这种谎报的成本很高 —— 人会据此放弃一次本该做的安全更新。
 */
export type UpdateVerdict =
  | 'up_to_date'
  | 'update_available'
  | 'local_modified'
  | 'unknown';

/** 单个文件的比对结果 */
export interface UpdateFileDiff {
  /** `index.mjs` 或依赖名 */
  name: string;
  /** 清单里记录的哈希（本地"应然"值） */
  installedSha256: string | null;
  /** 上游当前内容哈希；取不到为 null */
  upstreamSha256: string | null;
  changed: boolean;
}

export interface PluginUpdateInfo {
  pluginId: string;
  verdict: UpdateVerdict;
  /** 比对的上游包名；来源未知时为 null */
  package: string | null;
  /** 来源怎么定下来的：清单里记的 / 从目录反查的 */
  packageSource: 'manifest' | 'catalog' | null;
  installedVersion: string | null;
  upstreamVersion: string | null;
  channel: 'npm' | 'github' | null;
  files: UpdateFileDiff[];
  /** 一句话说明（`unknown` 时含具体原因） */
  message: string;
}

export interface PluginUpdateCheck {
  /** 从未检查过时为 null（存档端点）；手动检查总有值 */
  checkedAt: string | null;
  total: number;
  updatesAvailable: number;
  results: PluginUpdateInfo[];
  message: string;
}
