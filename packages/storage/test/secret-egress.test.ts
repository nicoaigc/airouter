/**
 * 密钥出口审计（D-17 的配套约束）。
 *
 * 不做静态加密之后，"明文只在库里"是唯一的安全假设。
 * 这个文件的职责就是把该假设守死：
 *   凡是可能离开进程的地方（响应、日志、导出、错误体），
 *   都不许出现明文。
 *
 * 这些断言之所以不放在 api 包的测试里，是因为它们检验的是
 * 「storage 返回什么 + core 怎么脱敏」这条链，与 HTTP 无关。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  resolveCandidates,
  pickActiveKey,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';
import { maskSecret, redactDeep, containsPlaintextSecret } from '@airouter/core';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));

let handle: DatabaseHandle;
let db: Database;

const RAW_SECRET = 'sk-ms-abcdefgh1234';
const RAW_SECRET_2 = 'st-xyz9876543210zzzz';

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  await runMigrations(db, loadMigrationSql(DRIZZLE_DIR).sqlText);
});

beforeEach(async () => {
  await db.execute(sql`
    truncate table account_api_keys, alias_bindings, model_aliases, accounts restart identity cascade
  `);
});

afterAll(async () => {
  await handle?.close();
});

async function seed() {
  const acc = await db.execute<{ account_pk: string }>(sql`
    insert into accounts (name, provider_type, openai_base_url)
    values ('acc', 'modelscope', 'https://a.example/v1') returning account_pk
  `);
  const accountPk = acc.rows[0]!.account_pk;

  await db.execute(sql`
    insert into account_api_keys (account_pk, secret_plain, status, sort_order, fingerprint)
    values (${accountPk}, ${RAW_SECRET}, 'active', 0, 'fp1'),
           (${accountPk}, ${RAW_SECRET_2}, 'active', 1, 'fp2')
  `);
  await db.execute(sql`insert into model_aliases (alias) values ('fast')`);
  await db.execute(sql`
    insert into alias_bindings (alias, account_pk, real_model, priority)
    values ('fast', ${accountPk}, 'm-1', 0)
  `);
  return accountPk;
}

describe('候选列表：明文不得扩散', () => {
  it('resolveCandidates 的返回值不含任何密钥字段', async () => {
    await seed();
    const candidates = await resolveCandidates(db, 'fast');
    const json = JSON.stringify(candidates);
    expect(containsPlaintextSecret(json)).toBe(false);
    expect(json).not.toContain(RAW_SECRET);
    for (const c of candidates) {
      expect(Object.keys(c)).not.toContain('secretPlain');
      expect(Object.keys(c)).not.toContain('secret_plain');
    }
  });

  it('即使候选数很多，序列化后也扫不到明文（防"拼进额外字段"）', async () => {
    await seed();
    const candidates = await resolveCandidates(db, 'fast');
    expect(containsPlaintextSecret(JSON.stringify(candidates, null, 2))).toBe(false);
  });
});

describe('Key 列表响应：只允许掩码', () => {
  it('模拟列表接口：把 pickActiveKey 的结果直接返回是错的，必须先掩码', async () => {
    const accountPk = await seed();
    const key = await pickActiveKey(db, accountPk);
    expect(key).not.toBeNull();

    // 错误做法：原样返回 → 必须被检出
    const badResponse = { data: [{ key_pk: key!.keyPk, secret: key!.secretPlain }] };
    expect(containsPlaintextSecret(JSON.stringify(badResponse))).toBe(true);

    // 正确做法：只给掩码
    const goodResponse = { data: [{ key_pk: key!.keyPk, masked: maskSecret(key!.secretPlain) }] };
    const goodJson = JSON.stringify(goodResponse);
    expect(containsPlaintextSecret(goodJson)).toBe(false);
    expect(goodJson).toContain('****');
    // 掩码仍保留末 4 位，便于人工核对
    expect(goodJson).toContain(RAW_SECRET.slice(-4));
  });

  it('深脱敏能兜住"不小心把整行塞进响应"', async () => {
    const accountPk = await seed();
    const rows = await db.execute<Record<string, unknown>>(
      sql`select key_pk, secret_plain, fingerprint from account_api_keys where account_pk = ${accountPk}`
    );
    // 整行原样 → 有明文
    expect(containsPlaintextSecret(JSON.stringify(rows.rows))).toBe(true);
    // 深脱敏后 → 干净
    const cleaned = redactDeep({ data: rows.rows });
    expect(containsPlaintextSecret(JSON.stringify(cleaned))).toBe(false);
  });
});

describe('日志与错误体：兜底脱敏', () => {
  it('把上游 Key 拼进错误消息后，脱敏能清掉', async () => {
    const accountPk = await seed();
    const key = await pickActiveKey(db, accountPk);
    const badLogLine = `upstream auth failed, used key ${key!.secretPlain}`;
    expect(containsPlaintextSecret(badLogLine)).toBe(true);
    const cleaned = redactDeep(badLogLine);
    expect(containsPlaintextSecret(cleaned)).toBe(false);
  });

  it('任何一个含密钥的请求头写进日志都会被检出', () => {
    const headers = {
      authorization: `Bearer ${RAW_SECRET}`,
      'x-api-key': RAW_SECRET_2,
    };
    expect(containsPlaintextSecret(JSON.stringify(headers))).toBe(true);
    expect(containsPlaintextSecret(JSON.stringify(redactDeep(headers)))).toBe(false);
  });
});

describe('库里的明文确实是明文（D-17 的事实）', () => {
  it('secret_plain 列读到的是原值，没有加密层', async () => {
    const accountPk = await seed();
    const r = await db.execute<{ secret_plain: string }>(
      sql`select secret_plain from account_api_keys where account_pk = ${accountPk} order by sort_order limit 1`
    );
    expect(r.rows[0]!.secret_plain).toBe(RAW_SECRET);
  });

  it('fingerprint 仍可用于去重，且不含原文', async () => {
    const accountPk = await seed();
    const r = await db.execute<{ fingerprint: string }>(
      sql`select fingerprint from account_api_keys where account_pk = ${accountPk} limit 1`
    );
    expect(r.rows[0]!.fingerprint).not.toBe(RAW_SECRET);
    expect(r.rows[0]!.fingerprint.length).toBeLessThan(RAW_SECRET.length);
  });
});
