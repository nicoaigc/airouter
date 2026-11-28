import { z } from 'zod';

/** 只取标准 /v1/models 的最小字段，未知字段透传不丢。 */
// zod 4 移除了 .passthrough()，改用 looseObject 保留上游扩展字段。
export const upstreamModelSchema = z.looseObject({ id: z.string().min(1) });

export const modelsResponseSchema = z.object({
  object: z.literal('list').optional(),
  data: z.array(upstreamModelSchema),
});

const uuid = z.string().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  'invalid uuid',
);

/**
 * 手动登记一个目录条目。
 *
 * 用途：部分供应商（如火山 Agent Plan 企业版）根本没有 `/v1/models`，
 * 自动拉取永远失败，但它的真实模型 ID 是已知的。此时由人直接登记，
 * 写入后即成为 `source='manual'`，自动刷新永远不会覆盖它。
 */
export const manualCatalogInput = z.object({
  accountPk: uuid,
  realModel: z.string().trim().min(1).max(200),
  displayName: z.string().trim().min(1).max(200).optional(),
  status: z.enum(['active', 'unavailable']).optional(),
});
export type ManualCatalogInput = z.infer<typeof manualCatalogInput>;

export type CatalogSource = 'discovered' | 'manual' | 'legacy';
export type CatalogStatus = 'active' | 'unavailable';

export interface CatalogRow {
  catalogPk: string;
  accountPk: string;
  realModel: string;
  displayName: string;
  source: CatalogSource;
  status: CatalogStatus;
  lastSeenAt: Date;
}
