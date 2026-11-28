/**
 * 签到结果的当日快照仓储。
 *
 * 面板要在不碰上游的前提下回答"今天签没签"，所以这里钉住两件事：
 * 日历日按 +08:00 算（早上 8 点前不能把昨天算成今天），
 * 以及同一账号当天重复签到是覆盖而不是追加。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { fileURLToPath } from 'node:url';
import {
  createPgliteDatabase,
  loadMigrationSql,
  runMigrations,
  truncateAllTables,
  checkinDayOf,
  listPluginCheckinResults,
  recordPluginCheckinResults,
  type Database,
  type DatabaseHandle,
} from '@airouter/storage';

const DRIZZLE_DIR = fileURLToPath(new URL('../drizzle/', import.meta.url));
let handle: DatabaseHandle;
let db: Database;

beforeAll(async () => {
  handle = createPgliteDatabase();
  const { sqlText } = loadMigrationSql(DRIZZLE_DIR);
  await runMigrations(handle.db, sqlText);
  db = handle.db;
}, 60_000);
afterAll(async () => { await handle.close(); });
beforeEach(async () => { await truncateAllTables(db); });

describe('签到结果仓储', () => {
  it('日历日按 +08:00：北京时间早上仍算同一天', () => {
    expect(checkinDayOf(new Date('2026-11-28T00:30:00.000Z'))).toBe('2026-11-28');
    expect(checkinDayOf(new Date('2026-11-27T15:30:00.000Z'))).toBe('2026-11-27');
  });

  it('写入后能按当天读回；同账号再签是覆盖，不是两条', async () => {
    await recordPluginCheckinResults(db, [{
      pluginId: 'demo-runtime', accountPk: 'acc-1', ok: true,
      outcome: 'claimed', checkinClass: 'claimed', credit: 100, message: null,
    }]);
    let rows = await listPluginCheckinResults(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      pluginId: 'demo-runtime', accountPk: 'acc-1',
      checkinClass: 'claimed', credit: 100,
    });
    expect(rows[0]?.day).toBe(checkinDayOf());

    await recordPluginCheckinResults(db, [{
      pluginId: 'demo-runtime', accountPk: 'acc-1', ok: true,
      outcome: 'done', checkinClass: 'already', credit: 100, message: null,
    }]);
    rows = await listPluginCheckinResults(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.checkinClass).toBe('already');
  });

  it('按日隔离：昨天的结论不会混进今天', async () => {
    await recordPluginCheckinResults(db, [{
      pluginId: 'demo-runtime', accountPk: 'acc-1', ok: true,
      outcome: 'claimed', checkinClass: 'claimed',
    }]);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    expect(await listPluginCheckinResults(db, checkinDayOf(yesterday))).toHaveLength(0);
    expect(await listPluginCheckinResults(db)).toHaveLength(1);
  });
});
