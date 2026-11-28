/**
 * 后台活动留痕的格式与可靠性。
 *
 * 钉住三件事：
 * ① 续期/签到的结论真的进了 operation_traces（配置页可见）
 * ② 业务分类（claimed/already/failed）进 action，成败进 result
 * ③ 留痕写失败被吞掉，绝不反过来影响已经发生的业务动作
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { listOperationTraces, type Database } from '@airouter/storage';
import {
  recordAutoRefreshTrace,
  recordCheckinTrace,
} from '../src/plugin-activity-log';
import { createPluginFixture, type PluginFixture } from './plugin-fixture';

let F: PluginFixture;

beforeAll(async () => { F = await createPluginFixture(); }, 60_000);
afterAll(async () => { await F.dispose(); });
beforeEach(async () => { await F.reset(); });

describe('插件后台活动留痕', () => {
  it('自动续期成功与失败都留痕，槽位可追溯', async () => {
    await recordAutoRefreshTrace(F.db, {
      pluginId: 'meoo', provider: 'meoo', slot: '9a7db57a', ok: true,
    });
    await recordAutoRefreshTrace(F.db, {
      pluginId: 'meoo', provider: 'meoo', slot: 'default', ok: false,
    });

    const rows = await listOperationTraces(F.db, 10);
    expect(rows).toHaveLength(2);
    const ok = rows.find((r) => r.result === 'ok');
    const bad = rows.find((r) => r.result === 'failed');
    expect(ok?.action).toBe('plugin.credential.auto-refresh:ok');
    expect(ok?.target).toContain('plugin:meoo');
    expect(ok?.target).toContain('slot:9a7db57a');
    expect(bad?.action).toBe('plugin.credential.auto-refresh:failed');
    expect(bad?.target).toContain('slot:default');
  });

  it('签到留痕区分自动/手动，分类与积分可读', async () => {
    await recordCheckinTrace(F.db, {
      pluginId: 'autoclaw', accountName: 'AutoClaw3043',
      checkinClass: 'claimed', ok: true, credit: 30,
    }, 'auto');
    await recordCheckinTrace(F.db, {
      pluginId: 'astudio', accountName: 'Astudio3043',
      checkinClass: 'already', ok: true,
    }, 'manual');
    await recordCheckinTrace(F.db, {
      pluginId: 'orcaterm', accountName: 'OrcaTerm3043',
      checkinClass: 'failed', ok: false,
    }, 'auto');

    const rows = await listOperationTraces(F.db, 10);
    expect(rows).toHaveLength(3);
    const byAction = new Map(rows.map((r) => [r.action, r]));
    expect(byAction.get('plugin.checkin.auto:claimed')?.target)
      .toBe('plugin:autoclaw / account:AutoClaw3043 / +30 credit');
    expect(byAction.get('plugin.checkin.auto:claimed')?.result).toBe('ok');
    expect(byAction.get('plugin.checkin.manual:already')?.result).toBe('ok');
    expect(byAction.get('plugin.checkin.auto:failed')?.result).toBe('failed');
  });

  it('留痕写入失败只告警，不抛给调用方', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const broken = {} as Database;
      await expect(recordAutoRefreshTrace(broken, {
        pluginId: 'meoo', provider: 'meoo', slot: 's', ok: true,
      })).resolves.toBeUndefined();
      await expect(recordCheckinTrace(broken, {
        pluginId: 'meoo', accountName: 'MeooImjcw', checkinClass: 'claimed', ok: true,
      }, 'auto')).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
