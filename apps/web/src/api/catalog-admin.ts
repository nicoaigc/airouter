/**
 * 模型目录的手写端点。
 *
 * ── 为什么不放进 client.ts ──
 * 那个文件已经贴着 800 行门禁（check:lines），再加方法会直接把门禁弄红。
 * 这里只依赖 client.ts 导出的 `request`，是单向引用，不会成环。
 */
import { request } from './client';
import type { CatalogRowView } from './catalog-types';

/** 与后端 `manualCatalogInput` 对齐 */
export interface ManualCatalogInput {
  accountPk: string;
  realModel: string;
  displayName?: string;
  status?: 'active' | 'unavailable';
}

/** 手动登记（同账户同 ID 再提交一次就是更新），返回落库后的完整行 */
export function addManualCatalogEntry(input: ManualCatalogInput): Promise<CatalogRowView> {
  return request<CatalogRowView>('/model-catalog', { method: 'POST', body: input });
}

/** 撤销一个目录条目；accountPk 与 catalogPk 必须属于同一条目 */
export function removeCatalogEntry(accountPk: string, catalogPk: string): Promise<void> {
  return request<void>(`/model-catalog/${encodeURIComponent(catalogPk)}`, {
    method: 'DELETE',
    query: { accountPk },
  });
}

/** 一键清除全部不可用条目（跨账户），返回实际删除数 */
export function clearUnavailableCatalog(): Promise<{ removed: number }> {
  return request<{ removed: number }>('/model-catalog/unavailable', { method: 'DELETE' });
}
