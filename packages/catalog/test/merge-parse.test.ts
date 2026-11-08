import { describe, it, expect } from 'vitest';
import { mergeCatalog, parseModelsPayload, assertCatalogPath, CatalogParseError } from '@airouter/catalog';
import { M0_DEFAULT_OUTBOUND_POLICY } from '@airouter/upstream';
import type { CatalogRow } from '@airouter/contracts';

const at = new Date('2026-11-05T00:00:00.000Z');
const row = (realModel: string, source: CatalogRow['source'], status: CatalogRow['status'] = 'active'): CatalogRow => ({
  catalogPk: `${source}:${realModel}`,
  accountPk: 'acc-1',
  realModel,
  displayName: source === 'manual' ? '人工命名 X' : realModel,
  source,
  status,
  lastSeenAt: at,
});

describe('FR-27 畸形响应不清空目录（方案 A）', () => {
  it('合法 /v1/models 响应解析出模型 id', () => {
    const text = JSON.stringify({ object: 'list', data: [{ id: 'm-a' }, { id: 'm-b', owned_by: 'x' }] });
    expect(parseModelsPayload(text)).toEqual(['m-a', 'm-b']);
  });

  for (const [name, payload] of [
    ['非法 JSON', '{oops'],
    ['缺 data', '{"object":"list"}'],
    ['条目缺 id', '{"data":[{"owned_by":"x"}]}'],
    ['空目录', '{"data":[]}'],
  ] as const) {
    it(`${name} → 抛 CatalogParseError，调用方可保留上一版快照`, () => {
      expect(() => parseModelsPayload(payload)).toThrow(CatalogParseError);
    });
  }
});

describe('FR-28 只增不删 / 人工项不覆盖', () => {
  it('新增模型标 discovered，目录不参与选路（不触碰绑定表）', () => {
    const result = mergeCatalog({ existing: [row('m-a', 'discovered')], fetchedIds: ['m-a', 'm-b'], accountPk: 'acc-1', atUtc: at });
    expect(result.added).toBe(1);
    expect(result.unchanged).toBe(1);
    expect(result.rows.find((r) => r.realModel === 'm-b')?.source).toBe('discovered');
  });

  it('供应商不再列出的模型标 unavailable，不物理删除', () => {
    const result = mergeCatalog({ existing: [row('m-a', 'discovered'), row('m-b', 'discovered')], fetchedIds: ['m-a'], accountPk: 'acc-1', atUtc: at });
    expect(result.unavailable).toBe(1);
    expect(result.rows).toHaveLength(2);
    expect(result.rows.find((r) => r.realModel === 'm-b')?.status).toBe('unavailable');
  });

  it('manual / legacy 项不被覆盖，同 id 冲突进需复核列表', () => {
    const existing = [row('m-a', 'manual'), row('m-b', 'legacy')];
    const result = mergeCatalog({ existing, fetchedIds: ['m-a', 'm-c'], accountPk: 'acc-1', atUtc: at });
    expect(result.rows.find((r) => r.realModel === 'm-a')?.displayName).toBe('人工命名 X');
    expect(result.conflicts).toContain('m-a');
    expect(result.rows.find((r) => r.realModel === 'm-b')?.source).toBe('legacy');
    expect(result.added).toBe(1);
  });

  it('RV-13：新增行的 catalogPk 留空串供 storage 生成 uuid，不再拼字符串', () => {
    const result = mergeCatalog({ existing: [], fetchedIds: ['m-x'], accountPk: 'acc-1', atUtc: at });
    const addedRow = result.rows.find((r) => r.realModel === 'm-x');
    // uuid 列不能写入 'discovered:m-x' 这类字符串，否则真实入库会报类型错误
    expect(addedRow?.catalogPk).toBe('');
    expect(addedRow?.catalogPk).not.toMatch(/^discovered:/);
  });
});

describe('RV-22 NFR-18 目录刷新路径固定', () => {
  it('从已校验 base_url 派生固定 /v1/models', () => {
    expect(assertCatalogPath('https://api.example.com')).toBe('https://api.example.com/v1/models');
    expect(assertCatalogPath('https://api.example.com/')).toBe('https://api.example.com/v1/models');
  });

  it('出站策略路径不是 /v1/models 时拒绝（防有人改策略绕过）', () => {
    expect(M0_DEFAULT_OUTBOUND_POLICY.allowedPath).toBe('/v1/models');
  });
});
