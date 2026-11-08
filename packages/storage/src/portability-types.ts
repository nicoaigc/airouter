/**
 * 导入导出的**类型契约**。
 *
 * 放在 storage 而不是 admin，是因为导出/导入的读写都在 storage 里，
 * 而依赖方向必须是 admin → storage。若类型留在 admin，
 * storage 就得反向依赖 admin，`check:packages` 会拦住 ——
 * 那条规则存在的理由正是防止这种"业务层与存储层焊在一起"。
 *
 * 实际定义（ExportBundle / ImportPlan 等）见本文件。
 */
/**
 * 配置导入导出（FR-06 / D-03 配置迁移）。
 *
 * 两条硬约束决定了这个模块的形状：
 *
 * 1. **导出不含任何密钥**。导出文件是给人看、给人搬的，一旦含明文，
 *    它就会进网盘、进聊天记录。因此导出里 Key 只留 `masked` 与
 *    `fingerprint`，导入时要求重新录入 secret。
 * 2. **dry-run 必须零写入**。实现方式是「纯函数算计划 + 独立函数执行」，
 *    不是「一个函数带 dryRun 布尔」（那个参数迟早传错）。
 */

export interface ExportAccount {
  name: string;
  providerType: string;
  openaiBaseUrl: string | null;
  anthropicBaseUrl: string | null;
  anthropicAuthStyle: string | null;
  anthropicStreamProtocol: string | null;
  status: string;
  /** 只导出掩码，不导出明文 —— 见文件头注释 */
  keys: Array<{ masked: string; fingerprint: string; alias: string | null; status: string; sortOrder: number }>;
}

export interface ExportAlias {
  alias: string;
  status: string;
  bindings: Array<{ accountName: string; realModel: string; priority: number; status: string }>;
}

export interface ExportBundle {
  /** 格式版本：导入时据此拒绝不认识的版本，而不是猜 */
  formatVersion: 1;
  exportedAt: string;
  /** 导出时的 schema 指纹，便于排查"导出的库和导入的库不是一代" */
  schemaHint: string;
  accounts: ExportAccount[];
  aliases: ExportAlias[];
  providerTypes: Array<{ typeKey: string; strategyType: string; config: Record<string, unknown> | null; builtIn: boolean }>;
}

/* ── 导入 ─────────────────────────────────────────────────── */

export interface ImportConflict {
  kind: 'account' | 'alias' | 'provider_type' | 'binding';
  key: string;
  reason: string;
}

export interface ImportPlan {
  /** 将新增的账户（按 status 分桶，与 PRD 验收口径一致） */
  accountsToAdd: { active: number; disabled: number };
  /** 将新增的别名 */
  aliasesToAdd: number;
  /** 将新增的绑定 */
  bindingsToAdd: number;
  /** 将新增的供应商类型 */
  providerTypesToAdd: number;
  /** 需要人工确认的冲突 */
  conflicts: ImportConflict[];
  /** 因数据不合法被跳过 */
  skipped: Array<{ kind: string; key: string; reason: string }>;
  /** 总计（便于展示一行摘要） */
  summary: string;
}

