/**
 * 管理面 · 客户端 Key 与供应商类型（FR-04 / FR-02）。
 *
 * 客户端 Key 有两处与上游 Key 本质不同的地方，必须分开处理：
 *
 * 1. **库里存哈希，不存明文**。上游 Key 要拿去转发给供应商，所以必须以
 *    可还原形式存在（D-17 决定明文）；客户端 Key 只需"比对是否一致"，
 *    存哈希即可 —— 这里没有"要不要加密"的选择题，哈希是唯一正确答案。
 * 2. **明文只在创建那一刻出现一次**。之后任何读接口都拿不到它，
 *    这是 PRD 「只显示一次」的来源。生成的明文连日志都不进。
 */
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { clientKeyInput, providerTypeInput, providerTypePatch } from '@airouter/contracts';
import {
  createClientKey as repoCreateClientKey,
  deleteClientKey as repoDeleteClientKey,
  deleteProviderType,
  listClientKeys as repoListClientKeys,
  listProviderTypes,
  recordOperation,
  setClientKeyStatus,
  upsertProviderType,
  type Database,
} from '@airouter/storage';
import { AdminError } from './errors';

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    throw AdminError.invalid('invalid request body', {
      fields: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return r.data;
}

/**
 * 客户端 Key 的明文格式：`sk-airouter-` + 32 字节 base64url。
 *
 * 前缀是刻意的：让它能被 core 的 redactText 模式识别出来
 * （日志里一旦误打成明文，脱敏兜底能命中），也让使用者一眼看出
 * "这是本网关的 Key，不是某家供应商的"。
 */
function generateClientSecret(): string {
  return `sk-airouter-${randomBytes(32).toString('base64url')}`;
}

/** 存库的是 SHA-256，不是明文，也不是慢哈希（详见下方注释）。 */
export function hashClientSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export async function listClientKeys(db: Database) {
  // 注意：这里必须是 repoListClientKeys。写成 listClientKeys 会变成无限自我递归，
  // tsc 不会报错（签名完全合法），只在运行时栈溢出 → 500。
  return repoListClientKeys(db);
}

export async function createClientKey(db: Database, body: unknown) {
  const input = parse(clientKeyInput, body);
  const secret = generateClientSecret();
  const created = await repoCreateClientKey(db, {
    name: input.name,
    secretHash: hashClientSecret(secret),
    secret,
    scopes: input.scopes,
    status: input.status,
  });

  /**
   * 留痕里只记 client_key_pk，不记 secret。
   * operation_traces 会被管理面读出来展示，把明文写进去等于
   * 用一个"审计"功能把密钥永久存进了另一个表。
   */
  await recordOperation(db, {
    action: 'client_key.create',
    target: `client_key:${created.clientKeyPk}`,
    result: 'ok',
  });
  return created;
}

export async function changeClientKeyStatus(db: Database, clientKeyPk: string, body: unknown) {
  const { status } = parse(
    z.object({ status: z.enum(['active', 'disabled']) }),
    body
  );
  const ok = await setClientKeyStatus(db, clientKeyPk, status);
  if (!ok) throw AdminError.notFound('client key');
  await recordOperation(db, {
    action: `client_key.${status === 'active' ? 'enable' : 'disable'}`,
    target: `client_key:${clientKeyPk}`,
    result: 'ok',
  });
  const all = await repoListClientKeys(db);
  return all.find((k) => k.clientKeyPk === clientKeyPk) ?? null;
}

export async function removeClientKey(db: Database, clientKeyPk: string) {
  const ok = await repoDeleteClientKey(db, clientKeyPk);
  if (!ok) throw AdminError.notFound('client key');
  await recordOperation(db, {
    action: 'client_key.delete',
    target: `client_key:${clientKeyPk}`,
    result: 'ok',
  });
  return { deleted: true };
}

/* ── 供应商类型 ───────────────────────────────────────────── */

export async function listTypes(db: Database) {
  return listProviderTypes(db);
}

export async function upsertType(db: Database, body: unknown) {
  const input = parse(providerTypeInput, body);
  const row = await upsertProviderType(db, input);
  await recordOperation(db, {
    action: 'provider_type.upsert',
    target: `provider_type:${input.typeKey}`,
    result: 'ok',
  });
  return row;
}

export async function patchType(db: Database, typeKey: string, body: unknown) {
  const patch = parse(providerTypePatch, body);
  const all = await listProviderTypes(db);
  const current = all.find((t) => t.typeKey === typeKey);
  if (!current) throw AdminError.notFound('provider type');

  // builtIn 与 typeKey 都不参与更新：前者是身份，后者是主键
  const row = await upsertProviderType(db, {
    typeKey,
    strategyType: patch.strategyType ?? current.strategyType,
    config: patch.config ?? current.config ?? undefined,
    builtIn: current.builtIn,
  });
  await recordOperation(db, {
    action: 'provider_type.update',
    target: `provider_type:${typeKey}`,
    result: 'ok',
  });
  return row;
}

export async function removeType(db: Database, typeKey: string) {
  const ok = await deleteProviderType(db, typeKey);
  if (!ok) {
    /**
     * 两种失败含义完全不同，要分开报：
     *  - 不存在 → 404
     *  - 内置类型不可删 → 409
     * 混成一个 404 会让人以为"数据丢了"，而实际是"这段代码不让删"。
     */
    const all = await listProviderTypes(db);
    const found = all.find((t) => t.typeKey === typeKey);
    if (!found) throw AdminError.notFound('provider type');
    throw AdminError.duplicate('built-in provider type cannot be deleted');
  }
  await recordOperation(db, {
    action: 'provider_type.delete',
    target: `provider_type:${typeKey}`,
    result: 'ok',
  });
  return { deleted: true };
}
