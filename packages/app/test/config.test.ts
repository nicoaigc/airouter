import { describe, it, expect } from 'vitest';
import { loadConfig, createLagMonitor } from '@airouter/app';
import {
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  DEFAULT_MAX_LOG_ROWS,
  MIN_ROW_LIMIT,
  MAX_ROW_LIMIT,
} from '@airouter/storage';

describe('NFR-16 绑定地址不可配置', () => {
  it('无论 env 如何，host 恒为 127.0.0.1', () => {
    expect(loadConfig({ HOST: '0.0.0.0', PORT: '39000' } as NodeJS.ProcessEnv).host).toBe('127.0.0.1');
    expect(loadConfig({}).port).toBe(39000);
  });

  it('非法 PORT 直接拒绝启动', () => {
    expect(() => loadConfig({ PORT: 'abc' } as NodeJS.ProcessEnv)).toThrow(/PORT/);
    expect(() => loadConfig({ PORT: '70000' } as NodeJS.ProcessEnv)).toThrow(/PORT/);
  });

  it('D-17：密钥存储方式如实报告为明文，不假装有加密', () => {
    // 以前这个位置是 masterKeyConfigured，在不再需要主密钥后它恒为 false，
    // 会让人误以为"配置没配好"。改成如实说明存法。
    expect(loadConfig({}).secretStorage).toBe('plaintext');
    // 即使 env 里塞了主密钥也不改变存储方式（避免残留配置误导）
    expect(
      loadConfig({ AIROUTER_MASTER_KEY: 'x' } as NodeJS.ProcessEnv).secretStorage
    ).toBe('plaintext');
  });

  it('lag monitor 可采集并停止（Q-10 基线样本）', () => {
    const mon = createLagMonitor(10);
    expect(mon.percentile(99)).toBeGreaterThanOrEqual(0);
    mon.stop();
  });
});

describe('FR-18 / 容量裁决 保留期配置', () => {
  it('默认保留天数与 storage 单一来源一致，避免两处漂移', () => {
    expect(loadConfig({}).retentionDays).toBe(DEFAULT_RETENTION_DAYS);
    // 1 分钟：等效清理速率 5 万行/60 s ≈ 833 行/s，必须高于压测基线 241 RPS，
    // 否则「5 万行上限」只是纸面数字（15 min 时仅 56 行/s，追不上写入）。
    expect(loadConfig({}).retentionCleanupIntervalMin).toBe(1);
  });

  it('行数上限默认与 storage 常量同源，且落在合法区间内', () => {
    const c = loadConfig({});
    expect(c.maxLogRows).toBe(DEFAULT_MAX_LOG_ROWS);
    expect(c.maxLogRows).toBeGreaterThanOrEqual(MIN_ROW_LIMIT);
    expect(c.maxLogRows).toBeLessThanOrEqual(MAX_ROW_LIMIT);
  });

  it('合法区间内可覆盖（周期上界 3 min，由清理速率推导）', () => {
    const c = loadConfig({
      RETENTION_DAYS: String(MAX_RETENTION_DAYS),
      RETENTION_CLEANUP_INTERVAL_MIN: '3',
      RETENTION_MAX_LOG_ROWS: String(MIN_ROW_LIMIT),
    } as NodeJS.ProcessEnv);
    expect(c.retentionDays).toBe(MAX_RETENTION_DAYS);
    expect(c.retentionCleanupIntervalMin).toBe(3);
    expect(c.maxLogRows).toBe(MIN_ROW_LIMIT);
  });

  it('周期 >3 min 必须拒绝：清理速率会跌破实测写入 241 RPS', () => {
    // 50,000 / (4 × 60) ≈ 208 行/s < 241 行/s ⇒ 行数单调增长。
    // 这条断言守住的是「5 万行上限」是否真的有效，不是配置口味问题。
    expect(() => loadConfig({ RETENTION_CLEANUP_INTERVAL_MIN: '4' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_CLEANUP_INTERVAL_MIN/);
    expect(() => loadConfig({ RETENTION_CLEANUP_INTERVAL_MIN: '15' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_CLEANUP_INTERVAL_MIN/);
  });

  it('超上限 / 非整数 / 负数必须拒绝启动，不能静默回落', () => {
    expect(() => loadConfig({ RETENTION_DAYS: '99999' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_DAYS/);
    expect(() => loadConfig({ RETENTION_DAYS: '1.5' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_DAYS/);
    expect(() => loadConfig({ RETENTION_CLEANUP_INTERVAL_MIN: '0' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_CLEANUP_INTERVAL_MIN/);
    expect(() => loadConfig({ RETENTION_CLEANUP_INTERVAL_MIN: '9999' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_CLEANUP_INTERVAL_MIN/);
    // 行数上限填 0 会让清理把表清空，必须与保留期一样拒绝
    expect(() => loadConfig({ RETENTION_MAX_LOG_ROWS: '0' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_MAX_LOG_ROWS/);
    expect(() => loadConfig({ RETENTION_MAX_LOG_ROWS: '1.5' } as NodeJS.ProcessEnv))
      .toThrow(/RETENTION_MAX_LOG_ROWS/);
  });
});

describe('FR-10 选路策略配置', () => {
  it('默认 priority：使用者配了 priority 就是在表达主备关系', () => {
    expect(loadConfig({}).routeStrategy).toBe('priority');
  });

  it('三种策略都可显式指定', () => {
    expect(loadConfig({ ROUTE_STRATEGY: 'round_robin' } as NodeJS.ProcessEnv).routeStrategy)
      .toBe('round_robin');
    expect(loadConfig({ ROUTE_STRATEGY: 'least_conn' } as NodeJS.ProcessEnv).routeStrategy)
      .toBe('least_conn');
    expect(loadConfig({ ROUTE_STRATEGY: 'random' } as NodeJS.ProcessEnv).routeStrategy)
      .toBe('random');
  });

  it('大小写与空白容错（允许 LEAST_CONN / 带空格，不因此拒绝启动）', () => {
    expect(loadConfig({ ROUTE_STRATEGY: ' LEAST_CONN ' } as NodeJS.ProcessEnv).routeStrategy)
      .toBe('least_conn');
  });

  it('拼错必须拒绝启动，而不是静默回落 priority', () => {
    /**
     * 这条是这个功能的**核心防线**。
     *
     * 静默回落的失效形式极其隐蔽：配置写着 least_conn、页面显示 least_conn、
     * 行为却是每次打第一个 Key —— 与 rrCursor 没接线时一模一样，
     * 只能靠观察请求分布才发现。宁可启动失败，也不许假装生效。
     */
    expect(() => loadConfig({ ROUTE_STRATEGY: 'round-robin' } as NodeJS.ProcessEnv))
      .toThrow(/ROUTE_STRATEGY/);
    expect(() => loadConfig({ ROUTE_STRATEGY: 'leastconn' } as NodeJS.ProcessEnv))
      .toThrow(/ROUTE_STRATEGY/);
    expect(() => loadConfig({ ROUTE_STRATEGY: 'weighted' } as NodeJS.ProcessEnv))
      .toThrow(/ROUTE_STRATEGY/);
    expect(() => loadConfig({ ROUTE_STRATEGY: '' } as NodeJS.ProcessEnv))
      .toThrow(/ROUTE_STRATEGY/);
  });
});
