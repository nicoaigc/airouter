/**
 * 管理面 · 配置导入导出（FR-06）。
 *
 * 端点设计的关键点：**dry-run 与执行是两个端点，不是一个带参数的端点**。
 *
 *   POST /config/import/dry-run  只读，永远不写
 *   POST /config/import/apply    真正写
 *
 * 为什么不用 `{ dryRun: true }` 参数：那个参数一旦被漏传或写成字符串
 * `"false"`（真值！），就会把"预览"变成"执行"。这不是假想的风险 ——
 * 配置类接口最常见的生产事故就是这个。
 */
import type { FastifyInstance } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  applyImport,
  collectExisting,
  exportBundle,
  maskedOnlyCheck,
  accountsNeedingKeys,
  type Database,
} from '@airouter/storage';
import { assertNoSecrets, planImport } from '@airouter/admin';
import { traceIdFor } from './trace';

export function registerPortabilityRoutes(app: FastifyInstance, db: Database): void {
  const P = '/api/v1/admin';

  /**
   * 导出。响应头带 Content-Disposition 让浏览器直接当文件下载，
   * 避免有人复制粘贴时截断。
   */
  app.get(`${P}/config/export`, async (req, reply) => {
    const bundle = await exportBundle(db);

    /**
     * 导出前必须过这道断言。它不是"防御性编程"，而是**唯一**能
     * 保证导出文件不含密钥的机械检查 —— 结构会随版本演进，
     * 某次加字段时很可能顺手把 secret 带上。
     */
    try {
      assertNoSecrets(bundle);
    } catch (err) {
      // 若真的命中了，宁可 500 也不导出 —— 泄漏一次就无法收回
      req.log.error({ err: (err as Error).message }, 'export bundle contains secrets; aborted');
      return reply.code(500).send(errorBody(
        ERROR_CODES.INTERNAL_ERROR,
        'export aborted: bundle contains secret fields',
        traceIdFor(req),
      ));
    }

    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    reply.header('Content-Disposition', `attachment; filename="airouter-config-${stamp}.json"`);
    reply.header('Content-Type', 'application/json; charset=utf-8');
    return bundle;
  });

  /**
   * 导入预览（dry-run）。**永远不写库**。
   *
   * 返回值里除了"会变更什么"，还给出 `accountsNeedingKeys` ——
   * 因为导出不含密钥，导入后这些账户是空的，使用者必须知道要去补。
   * 不给出这个提示的话，导入看起来"成功"但整条链路其实跑不通。
   */
  app.post(`${P}/config/import/dry-run`, async (req, reply) => {
    const existing = await collectExisting(db);
    const result = planImport(req.body, existing);

    if (!result.ok) {
      return reply.code(400).send(errorBody(
        ERROR_CODES.IMPORT_VALIDATION_FAILED,
        result.error,
        traceIdFor(req),
      ));
    }

    return {
      dryRun: true,
      // 逐字对应 PRD 验收口径：「新增 5 active / 1 disabled / 冲突 0 / 跳过 0」
      summary: result.plan.summary,
      plan: result.plan,
      /** 这些账户导入了但还没有 Key（导出不带密钥），必须手动补 */
      accountsNeedingKeys: accountsNeedingKeys(result.bundle),
      /** 机械确认导出包本身不含明文（若为 false 说明包有问题，应拒绝执行） */
      containsNoSecrets: maskedOnlyCheck(result.bundle),
    };
  });

  /**
   * 执行导入。
   *
   * 会先重跑一次 plan —— 不信任客户端传回来的 plan，
   * 因为它可能是几分钟前算的，库状态早已变化。
   * 用旧 plan 执行会导致"以为只加 5 个，实际覆盖了 2 个"。
   */
  app.post(`${P}/config/import/apply`, async (req, reply) => {
    const existing = await collectExisting(db);
    const result = planImport(req.body, existing);

    if (!result.ok) {
      return reply.code(400).send(errorBody(
        ERROR_CODES.IMPORT_VALIDATION_FAILED,
        result.error,
        traceIdFor(req),
      ));
    }

    if (!maskedOnlyCheck(result.bundle)) {
      return reply.code(400).send(errorBody(
        ERROR_CODES.IMPORT_VALIDATION_FAILED,
        'bundle contains non-masked key material; refusing to import',
        traceIdFor(req),
      ));
    }

    const applied = await applyImport(db, result.bundle, result.plan);
    return {
      dryRun: false,
      summary: result.plan.summary,
      applied,
      conflicts: result.plan.conflicts,
      skipped: result.plan.skipped,
      /** 提醒使用者：这些账户需要重新录入 Key 才能真正参与选路 */
      accountsNeedingKeys: accountsNeedingKeys(result.bundle),
    };
  });
}
