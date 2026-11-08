import { z } from 'zod';

/** 只取标准 /v1/models 的最小字段，未知字段透传不丢。 */
// zod 4 移除了 .passthrough()，改用 looseObject 保留上游扩展字段。
export const upstreamModelSchema = z.looseObject({ id: z.string().min(1) });

export const modelsResponseSchema = z.object({
  object: z.literal('list').optional(),
  data: z.array(upstreamModelSchema),
});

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
