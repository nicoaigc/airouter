import type { CatalogRow, CatalogSource, CatalogStatus } from '@airouter/contracts';

export interface MergeReport {
  rows: CatalogRow[];
  added: number;
  unavailable: number;
  unchanged: number;
  conflicts: string[];
}

export interface MergeInput {
  existing: CatalogRow[];
  fetchedIds: string[];
  accountPk: string;
  atUtc: Date;
}

/**
 * FR-28 冲突规则：
 *  - 只增不删：消失的 discovered 项标 unavailable，不物理删除；
 *  - 人工 / legacy 项绝不改写，同 id 冲突进 conflicts 列表；
 *  - 目录只读于选路，本函数不触碰 alias_bindings。
 */
export function mergeCatalog(input: MergeInput): MergeReport {
  const fetched = new Set(input.fetchedIds);
  const rows: CatalogRow[] = [];
  const conflicts: string[] = [];
  let added = 0;
  let unavailable = 0;
  let unchanged = 0;

  for (const row of input.existing) {
    if (row.source === 'manual' || row.source === 'legacy') {
      // 上游又列出同 id：保留人工值，但必须进「需复核」，不得静默忽略。
      if (fetched.has(row.realModel)) conflicts.push(row.realModel);
      rows.push({ ...row });
      continue;
    }
    const source: CatalogSource = 'discovered';
    if (fetched.has(row.realModel)) {
      const status: CatalogStatus = 'active';
      rows.push({ ...row, status, source, lastSeenAt: input.atUtc });
      unchanged += 1;
    } else {
      rows.push({ ...row, status: 'unavailable', source });
      unavailable += 1;
    }
  }

  for (const id of fetched) {
    if (input.existing.some((r) => r.realModel === id)) continue;
    rows.push({
      // catalogPk 由调用方（storage）生成 uuid；此处留空串表示「待插入的新行」，
      // 不再拼 'discovered:<id>'——那是字符串，写进 uuid 列会直接报错（评审 RV-13）。
      catalogPk: '',
      accountPk: input.accountPk,
      realModel: id,
      displayName: id,
      source: 'discovered',
      status: 'active',
      lastSeenAt: input.atUtc,
    });
    added += 1;
  }

  return { rows, added, unavailable, unchanged, conflicts: [...new Set(conflicts)] };
}
