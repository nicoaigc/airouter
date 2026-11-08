/**
 * 硬预占的真实库测试（FR-15 / P8）。
 *
 * 之前只有 pg-integration.test.ts 用**手写 SQL**验证条件 UPSERT 的语义，
 * 而 `reserveQuotaSlot` 本身（granted / remaining / release / 自动清理）
 * 没有直接覆盖 —— 手写 SQL 对了不等于仓储函数接线对了。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  createPgliteDatabase,
  runMigrations,
  loadMigrationSql,
  reserveQuotaSlot,
  cleanupQuotaReservations,
  quotaReservations,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));
const KEY = '66666666-6666-6666-6666-666666666666';
const OTHER_KEY = '77777777-7777-7777-7777-777777777777';
const T0 = new Date('2026-11-06T04:00:00Z');
const CONFIG = { windowSeconds: 60, maxRequests: 2 };
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let handle: DatabaseHandle;
let db: Database;

const reserve = (keyPk: string, time: Date, config = CONFIG) =>
  reserveQuotaSlot(db, { keyPk, at: time, config });
const allRows = () => db.select().from(quotaReservations);

beforeAll(async () => {
  handle = createPgliteDatabase();
  db = handle.db;
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(db, sqlText);
}, 60_000);

beforeEach(async () => {
  await db.delete(quotaReservations);
});

afterAll(async () => {
  await handle.close();
});

describe('reserveQuotaSlot 的额度语义', () => {
  it('限额内逐个放行，超额拒绝且不返回 release 句柄', async () => {
    const r1 = await reserve(KEY, T0);
    expect(r1.granted).toBe(true);
    expect(r1.remaining).toBe(1);

    const r2 = await reserve(KEY, T0);
    expect(r2.granted).toBe(true);
    expect(r2.remaining).toBe(0);

    const r3 = await reserve(KEY, T0);
    expect(r3.granted).toBe(false);
    expect(r3.remaining).toBe(0);
    expect(r3.release).toBeNull();
  });

  it('release 归还名额；重复 release 不会把计数减成负数', async () => {
    const r1 = await reserve(KEY, T0);
    await r1.release!();
    await r1.release!();

    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.reserved)).toBe(0);

    const r2 = await reserve(KEY, T0);
    expect(r2.granted).toBe(true);
    expect(r2.remaining).toBe(1);
  });

  it('未配置配额时直接放行且不写库', async () => {
    const r = await reserve(KEY, T0, { windowSeconds: 60, maxRequests: 0 });
    expect(r.granted).toBe(true);
    expect(await allRows()).toHaveLength(0);
    await r.release!();
  });

  it('不同 Key 的计数互不干扰', async () => {
    expect((await reserve(KEY, T0)).granted).toBe(true);
    expect((await reserve(KEY, T0)).granted).toBe(true);
    expect((await reserve(KEY, T0)).granted).toBe(false);
    expect((await reserve(OTHER_KEY, T0)).granted).toBe(true);
  });
});

describe('过期预占行的清理', () => {
  it('新窗口首次预占自动清掉 2 倍窗口之前的行，且只清本 Key', async () => {
    for (const m of [0, 1, 2]) expect((await reserve(KEY, at(m))).granted).toBe(true);
    // 另一个 Key 的旧窗口不该被本 Key 的自动清理误删
    expect((await reserve(OTHER_KEY, at(0))).granted).toBe(true);
    expect(await allRows()).toHaveLength(4);

    const r5 = await reserve(KEY, at(5));
    expect(r5.granted).toBe(true);

    const rest = await allRows();
    // KEY 的 W0/W1/W2 被清，只剩 W5；OTHER_KEY 的 W0 保留
    expect(rest).toHaveLength(2);
    const keyRows = rest.filter((r) => r.keyPk === KEY);
    expect(keyRows).toHaveLength(1);
    expect(keyRows[0]!.windowStart.toISOString()).toBe('2026-11-06T04:05:00.000Z');
  });

  it('cleanupQuotaReservations 按 cutoff 删除并返回删除行数', async () => {
    for (const m of [0, 1, 2]) await reserve(KEY, at(m));
    expect(await allRows()).toHaveLength(3);

    const n = await cleanupQuotaReservations(db, { beforeUtc: at(2) });
    expect(n).toBe(2);
    expect(await allRows()).toHaveLength(1);
  });
});
