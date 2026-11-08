/**
 * 管理面 · 供应商账户与上游 Key（FR-04）。
 *
 * 这一层只做三件事：校验输入、调 storage、留痕。
 * 不直接拼 SQL、不碰明文列 —— 明文的生命周期必须完整留在 storage 内，
 * 否则 `check:boundary` 会失败，而那条门禁存在的理由见 17 文档。
 */
import { z } from 'zod';
import {
  accountInput,
  accountKeyInput,
  accountKeyPatch,
  accountPatch,
  statusPatch,
} from '@airouter/contracts';
import {
  createAccount,
  createAccountKey,
  deleteAccount,
  deleteAccountKey,
  getAccount,
  getAccountKey,
  listAccountKeys,
  listAccounts,
  recordOperation,
  setAccountKeyStatus,
  setAccountStatus,
  updateAccount,
  updateAccountKey,
  type Database,
} from '@airouter/storage';
import { AdminError } from './errors';

/** zod 解析失败 → 400，并把字段路径带回去（前端能直接定位到哪个框）。 */
function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input ?? {});
  if (!r.success) {
    throw AdminError.invalid('invalid request body', {
      fields: r.error.issues.map((i) => ({
        path: i.path.join('.'),
        message: i.message,
      })),
    });
  }
  return r.data;
}

export async function listSuppliers(db: Database) {
  return listAccounts(db);
}

export async function getSupplier(db: Database, accountPk: string) {
  const row = await getAccount(db, accountPk);
  if (!row) throw AdminError.notFound('account');
  return row;
}

export async function createSupplier(db: Database, body: unknown) {
  const input = parse(accountInput, body);

  // 双协议至少要配一个 base_url，否则这个账户永远不可用，
  // 却会出现在列表里让人以为配好了 —— 这种"看着配好了其实调不通"
  // 是旧系统最常见的误配，在写入时就该挡掉。
  if (!input.openaiBaseUrl && !input.anthropicBaseUrl) {
    throw AdminError.invalid('at least one of openaiBaseUrl / anthropicBaseUrl is required');
  }

  const row = await createAccount(db, input);
  if (!row) throw new Error('account insert returned no row');
  await recordOperation(db, {
    action: 'account.create',
    target: `account:${row.accountPk}`,
    result: 'ok',
  });
  return getSupplier(db, row.accountPk);
}

export async function patchSupplier(db: Database, accountPk: string, body: unknown) {
  const patch = parse(accountPatch, body);
  await getSupplier(db, accountPk); // 不存在直接 404，不要静默 update 0 行
  const row = await updateAccount(db, accountPk, patch);
  if (!row) throw AdminError.notFound('account');
  await recordOperation(db, { action: 'account.update', target: `account:${accountPk}`, result: 'ok' });
  return row;
}

/**
 * 启停独立成端点：它会直接改变选路候选集合。
 * 放在 PATCH 里容易被"顺手改个名字"连带改掉，而后果是请求静默换路。
 */
export async function changeSupplierStatus(db: Database, accountPk: string, body: unknown) {
  const { status } = parse(statusPatch, body);
  await getSupplier(db, accountPk);
  const ok = await setAccountStatus(db, accountPk, status);
  if (!ok) throw AdminError.notFound('account');
  await recordOperation(db, {
    action: `account.${status === 'active' ? 'enable' : 'disable'}`,
    target: `account:${accountPk}`,
    result: 'ok',
  });
  return getSupplier(db, accountPk);
}

/**
 * 删账户会级联删掉它下面的 Key、别名绑定与目录项。
 * 因此返回被连带删除的绑定数 —— 让调用方能把"我删的是账户"和
 * "顺手删了 3 条路由"区分开，而不是事后发现某个别名空了。
 */
export async function removeSupplier(db: Database, accountPk: string) {
  const res = await deleteAccount(db, accountPk);
  if (!res.deleted) throw AdminError.notFound('account');
  await recordOperation(db, { action: 'account.delete', target: `account:${accountPk}`, result: 'ok' });
  return { deleted: true, removedBindings: res.removedBindings };
}

/* ── 账户下的 Key ─────────────────────────────────────────── */

export async function listKeys(db: Database, accountPk: string) {
  await getSupplier(db, accountPk);
  return listAccountKeys(db, accountPk);
}

/**
 * 新增 Key。
 *
 * 注意这里**没有任何脱敏代码**：脱敏发生在 storage 的 toKeyView 里，
 * 也就是数据一离开库表就已是掩码。如果在这一层脱敏，
 * 就等于"明文已经跨过了包边界"，那正是要避免的。
 */
/**
 * 写入一把**外部来源**的 Key（插件凭据用）。
 *
 * 与 `addKey` 的区别只有一处：**不做最短长度校验**。
 *
 * 为什么需要这个区别：`accountKeyInput` 的 `min(8)` 是给人手输入防呆的
 * （防止粘贴时漏了一半）。但插件的 token 来自外部文件，
 * 长度由那家供应商决定 —— 用 8 字符去卡它只会让某些插件
 * 莫名其妙地启用失败，而错误信息是"secret too short"，
 * 使用者根本不知道该改什么（他改不了对方的 token 格式）。
 *
 * 同时这里**跳过操作留痕**：插件凭据的写入不是"人做的操作"，
 * 记一条 key.create 会让留痕表里混进系统行为，
 * 将来查"谁改的"时产生噪音。改为由调用方记 plugin.enable。
 */
export async function addExternalKey(
  db: Database,
  accountPk: string,
  secret: string,
  alias: string,
): Promise<void> {
  await getSupplier(db, accountPk);
  const res = await createAccountKey(db, accountPk, { secret, alias });
  if (!res.ok) {
    // 同一账户下重复登记同一 token 说明插件被重复启用，不算错误
    return;
  }
}

export async function addKey(db: Database, accountPk: string, body: unknown) {
  const input = parse(accountKeyInput, body);
  await getSupplier(db, accountPk);

  const res = await createAccountKey(db, accountPk, input);
  if (!res.ok) {
    // 409 而不是静默成功：同一账户重复登记同一把 Key 会让用量归因分叉
    throw AdminError.duplicate('the same key is already registered under this account');
  }
  await recordOperation(db, {
    action: 'key.create',
    target: `account:${accountPk}`,
    result: 'ok',
  });
  return res.key;
}

export async function patchKey(db: Database, keyPk: string, body: unknown) {
  const patch = parse(accountKeyPatch, body);
  const row = await updateAccountKey(db, keyPk, patch);
  if (!row) throw AdminError.notFound('key');
  await recordOperation(db, { action: 'key.update', target: `key:${keyPk}`, result: 'ok' });
  return row;
}

export async function changeKeyStatus(db: Database, keyPk: string, body: unknown) {
  const { status } = parse(statusPatch, body);
  const ok = await setAccountKeyStatus(db, keyPk, status);
  if (!ok) throw AdminError.notFound('key');
  await recordOperation(db, {
    action: `key.${status === 'active' ? 'enable' : 'disable'}`,
    target: `key:${keyPk}`,
    result: 'ok',
  });
  // 回传所在账户的完整 Key 列表：前端可以原地刷新，
  // 不必再猜"这条属于哪个账户"
  return listKeysOfKey(db, keyPk);
}

/** 启停后回传所属账户的完整 Key 列表，省掉前端一次反查。 */
async function listKeysOfKey(db: Database, keyPk: string) {
  const found = await getAccountKey(db, keyPk);
  if (!found) throw AdminError.notFound('key');
  return listAccountKeys(db, found.accountPk);
}

export async function removeKey(db: Database, keyPk: string) {
  const ok = await deleteAccountKey(db, keyPk);
  if (!ok) throw AdminError.notFound('key');
  await recordOperation(db, { action: 'key.delete', target: `key:${keyPk}`, result: 'ok' });
  return { deleted: true };
}
