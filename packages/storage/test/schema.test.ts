import { describe, it, expect } from 'vitest';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  EXPECTED_TABLES, requestLogs, pluginRegistry, modelCatalog, modelCatalogSyncRuns,
  accountApiKeys, aliasBindings, clientApiKeys, requestStatsMinute, schemaMigrations,
} from '@airouter/storage';

describe('PRD §10.1 schema 定稿（M0）', () => {
  it('共 16 张表（15 张业务表 + schema_migrations 记账表）', () => {
    /**
     * 这里的数字是**表清单**的断言，不是"随便一个数"：
     * 加表必须来改它，改的时候顺带会被提醒"这张表要不要进 truncate 清单"。
     * 反过来说，若哪天莫名其妙少了一张，这条会先红。
     *
     * D-54 加 `schema_migrations`：它不属于业务表，但必须在这份清单里 ——
     * 重建库的脚本照清单 truncate，漏掉它会让新库带着旧记账启动，
     * 于是所有迁移被当成"已应用"，新加的表和列永远建不出来。
     */
    expect(EXPECTED_TABLES).toHaveLength(16);
    expect(getTableConfig(schemaMigrations).name).toBe('schema_migrations');
    expect(getTableConfig(pluginRegistry).name).toBe('plugin_registry');
    expect(getTableConfig(modelCatalog).name).toBe('model_catalog');
    expect(getTableConfig(modelCatalogSyncRuns).name).toBe('model_catalog_sync_runs');
  });

  it('request_logs 含 usage_mode 三态与 plugin_id', () => {
    const cols = getTableConfig(requestLogs).columns.map((c) => c.name);
    expect(cols).toContain('usage_mode');
    expect(cols).toContain('plugin_id');
    expect(cols).toContain('trace_id');
    expect(cols).toContain('failure_candidates');
    expect(cols).not.toContain('api_key');
  });

  it('plugin_registry.enabled 默认 false（默认全停）', () => {
    const col = getTableConfig(pluginRegistry).columns.find((c) => c.name === 'enabled');
    expect(col?.default).toBe(false);
  });

  it('request_logs 无任何正文列，且不预留（D-14 正文零存储）', () => {
    const cols = getTableConfig(requestLogs).columns.map((c) => c.name);
    for (const forbidden of ['request_body', 'response_body', 'body', 'messages', 'content', 'prompt', 'completion_text']) {
      expect(cols).not.toContain(forbidden);
    }
    // 只允许画像（整数/枚举）承载可排查信息
    expect(cols).toContain('request_shape');
  });

  it('目录表与同步报告表字段齐备，且不记响应正文', () => {
    const catCols = getTableConfig(modelCatalog).columns.map((c) => c.name);
    expect(catCols).toEqual(expect.arrayContaining(['account_pk', 'real_model', 'source', 'status', 'last_seen_at']));
    const runCols = getTableConfig(modelCatalogSyncRuns).columns.map((c) => c.name);
    expect(runCols).toContain('error_code');
    expect(runCols).not.toContain('response_body');
  });

  it('RV-15：子表必须有外键，删除账户不得留下孤儿 Key / 绑定 / 目录', () => {
    const fkTables = [accountApiKeys, aliasBindings, modelCatalog, modelCatalogSyncRuns];
    for (const t of fkTables) {
      const fks = getTableConfig(t).foreignKeys;
      expect(fks.length, `${getTableConfig(t).name} 缺外键`).toBeGreaterThan(0);
    }
  });

  it('RV-20：client_api_keys.secret_hash 唯一，防止同一明文重复登记', () => {
    const uniques = getTableConfig(clientApiKeys).indexes
      .filter((i) => i.config.unique)
      .map((i) => i.config.columns.map((c) => (c as { name: string }).name));
    expect(uniques).toContainEqual(['secret_hash']);
  });

  it('RV-23：分钟统计唯一键含 usage_mode，estimated/unknown 不得并入精确桶', () => {
    const uniques = getTableConfig(requestStatsMinute).indexes
      .filter((i) => i.config.unique)
      .map((i) => i.config.columns.map((c) => (c as { name: string }).name));
    expect(uniques.some((cols) => cols.includes('usage_mode'))).toBe(true);
  });

  /**
   * D-17（2026-11-06）：不做静态加密，列为明文。
   *
   * 这个断言是「决策的记录」而非「能力的削弱」：
   * 列名必须诚实叫 secret_plain，不许再叫 ciphertext ——
   * 存明文却叫密文，会让后来者以为「已加密，可放心」。
   * 若哪天要改回加密，这条断言会先失败，逼人面对决策变更。
   */
  it('D-17：上游 Key 列为明文，且列名不得伪装成密文', () => {
    const cols = getTableConfig(accountApiKeys).columns.map((c) => c.name);
    expect(cols).toContain('secret_plain');
    expect(cols).not.toContain('secret_ciphertext');
    // 也不许出现「看起来加密了」的列名
    for (const fake of ['secret_encrypted', 'secret_cipher', 'encrypted_value', 'kms_blob']) {
      expect(cols).not.toContain(fake);
    }
  });

  it('D-17：明文列之外，仍必须保留脱敏所需的 fingerprint 与掩码能力', () => {
    const cols = getTableConfig(accountApiKeys).columns.map((c) => c.name);
    // fingerprint 用于「同 Key 是否已登记」的去重，不依赖加密
    expect(cols).toContain('fingerprint');
    // 不允许整表就一个裸密钥列而没有去重依据
    expect(cols.filter((c) => c === 'fingerprint')).toHaveLength(1);
  });
});
