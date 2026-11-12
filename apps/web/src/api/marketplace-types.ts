/**
 * 在线插件市场的契约类型（D-36）。
 *
 * 单独一个文件而不是塞进 `client.ts`：那个文件已经贴着 800 行门禁，
 * 再放三组接口就会越线。类型与请求方法分离也便于组件直接引用而不必
 * 依赖整个 API 客户端模块。
 */

/** 目录条目。「已装」由服务端按落盘目录判定，前端不自己猜 */
export interface MarketplaceEntry {
  package: string;
  name: string;
  summaryZh: string;
  summaryEn: string;
  providers: string[];
  community: boolean;
  /** 落盘目录名 */
  id: string;
  installed: boolean;
}

export interface MarketplaceList {
  enabled: boolean;
  available: boolean;
  /** snapshot = 目录源不可达时的内置离线副本，界面必须如实标注 */
  source: 'live' | 'cache' | 'snapshot';
  stale: boolean;
  snapshotDate: string | null;
  fetchedAt: string | null;
  reason?: string;
  total: number;
  entries: MarketplaceEntry[];
  message: string;
}

/**
 * 下载到的源码**尚未落盘**：前端必须继续走 preview → 勾选 → commit。
 * `requiresPreview` 恒为 true，防止将来有人把这个响应当成"已安装"。
 */
export interface MarketplaceFetchResult {
  package: string;
  id: string;
  filename: string;
  version: string;
  contentBase64: string;
  bytes: number;
  sha256: string;
  providers: string[];
  hosts: string[];
  exportedNames: string[];
  warnings: string[];
  provenance: { channel: 'npm' | 'github'; url: string; integrity: string };
  requiresPreview: true;
  message: string;
}
