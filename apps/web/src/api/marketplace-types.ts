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
 * 多文件插件包里的一个同目录依赖（D-38）。
 *
 * `sha256` 在 preview 时由服务端算出并展示；commit 时必须原样回传，
 * 服务端重算比对后才落盘 —— 与入口那侧完全同一套 TOCTOU 防护。
 */
export interface PluginPackageFile {
  name: string;
  contentBase64: string;
  sha256?: string;
}

/** 预检/安装结果里的依赖摘要：不含内容，只有名字、体积与实测哈希 */
export interface PluginPackageFileFact {
  name: string;
  bytes: number;
  sha256: string;
}

/** 市场下载结果里额外带的体积信息（前端不需要回传） */
export interface MarketplacePackageFile extends PluginPackageFile {
  sha256: string;
  bytes: number;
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
  /** 入口引用的全部同目录依赖（传递闭包），逐文件带 sha256 */
  files: MarketplacePackageFile[];
  providers: string[];
  hosts: string[];
  exportedNames: string[];
  warnings: string[];
  provenance: {
    channel: 'npm' | 'github';
    url: string;
    /** 每个依赖的固定源地址，供预检页展示来源 */
    files: string[];
    integrity: string;
  };
  requiresPreview: true;
  message: string;
}
