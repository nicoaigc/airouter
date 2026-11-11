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

describe('FR-02 / NFR-19 请求体上限', () => {
  it('默认 64 MiB，而不是 Fastify 的 1 MiB，也不是一开始估的 16 MiB', () => {
    /**
     * 1 MiB 是 Fastify 的默认值，不是我们的决策。原项目（FastAPI）从不限制，
     * 迁移过来后它变成隐性功能退化。
     *
     * 为什么是 64 而不是 16：第一版按"三五张截图"估了 16 MiB，
     * 但真实长会话的体量由**工具调用历史**主导 —— 实测本机一个 agent 会话
     * 的 transcript 达 **40.6 MiB**（function_call/result 占 30 MiB）。
     * 16 MiB 只是换个地方再撞一次墙，所以按实测上限再加余量定 64 MiB。
     */
    const c = loadConfig({});
    expect(c.bodyLimitBytes).toBe(64 * 1024 * 1024);
    // 必须能容下实测到的 40.6 MiB 长会话
    expect(c.bodyLimitBytes).toBeGreaterThan(40.6 * 1024 * 1024);
  });

  it('可显式调大 / 调小（落在 256 KiB ~ 256 MiB 内）', () => {
    expect(loadConfig({ BODY_LIMIT_BYTES: String(128 * 1024 * 1024) } as NodeJS.ProcessEnv).bodyLimitBytes)
      .toBe(128 * 1024 * 1024);
    expect(loadConfig({ BODY_LIMIT_BYTES: String(256 * 1024) } as NodeJS.ProcessEnv).bodyLimitBytes)
      .toBe(256 * 1024);
    expect(loadConfig({ BODY_LIMIT_BYTES: String(256 * 1024 * 1024) } as NodeJS.ProcessEnv).bodyLimitBytes)
      .toBe(256 * 1024 * 1024);
  });

  it('上界必须大于默认值，否则"可配"是空话', () => {
    /**
     * 这条守的是一个很容易犯的设计错误：默认值等于上界时，配置项
     * 只能往下调，遇到"还不够大"就无路可走 —— 而这次的问题恰恰是
     * "默认值不够大"。上界留出余量，使用者才有自救手段。
     */
    const def = loadConfig({}).bodyLimitBytes;
    expect(loadConfig({ BODY_LIMIT_BYTES: String(256 * 1024 * 1024) } as NodeJS.ProcessEnv).bodyLimitBytes)
      .toBeGreaterThan(def);
  });

  it('超上下界必须拒绝：上界防 OOM（body 是整段读进内存的）', () => {
    // 256 KiB 以下：连"40 tools + 20 轮对话"（实测 0.08 MiB）都会紧张
    expect(() => loadConfig({ BODY_LIMIT_BYTES: '1024' } as NodeJS.ProcessEnv))
      .toThrow(/BODY_LIMIT_BYTES/);
    // 256 MiB 以上：body 不流式解析，实测峰值内存约 2×，再大就 OOM
    expect(() => loadConfig({ BODY_LIMIT_BYTES: String(512 * 1024 * 1024) } as NodeJS.ProcessEnv))
      .toThrow(/BODY_LIMIT_BYTES/);
    // 非整数同样拒绝，不静默取整
    expect(() => loadConfig({ BODY_LIMIT_BYTES: '1.5' } as NodeJS.ProcessEnv))
      .toThrow(/BODY_LIMIT_BYTES/);
    expect(() => loadConfig({ BODY_LIMIT_BYTES: 'abc' } as NodeJS.ProcessEnv))
      .toThrow(/BODY_LIMIT_BYTES/);
  });
});

describe('D-31 运行时插件启用清单（RUNTIME_PLUGINS）', () => {
  it('默认空数组：不执行任何第三方代码', () => {
    /**
     * 这条是 D-30/D-31 的默认口径：**装了不等于启用**。
     * 默认值一旦不是空，等于"放了插件目录就自动跑代码"。
     */
    expect(loadConfig({}).enabledRuntimePlugins).toEqual([]);
  });

  it('逗号分隔，去空白', () => {
    expect(loadConfig({ RUNTIME_PLUGINS: 'autoclaw,zcode' }).enabledRuntimePlugins)
      .toEqual(['autoclaw', 'zcode']);
    expect(loadConfig({ RUNTIME_PLUGINS: ' autoclaw , zcode ' }).enabledRuntimePlugins)
      .toEqual(['autoclaw', 'zcode']);
  });

  it('空段与尾逗号被丢弃，不产生空 id', () => {
    /**
     * 空 id 会让加载器去读 `plugins/runtime//manifest.json`，
     * 报一个与真实原因无关的 ENOENT，把日志噪音当成故障。
     */
    expect(loadConfig({ RUNTIME_PLUGINS: 'autoclaw,,zcode,' }).enabledRuntimePlugins)
      .toEqual(['autoclaw', 'zcode']);
    expect(loadConfig({ RUNTIME_PLUGINS: '   ' }).enabledRuntimePlugins).toEqual([]);
  });

  it('不校验 id 是否存在：先配后放插件是正常顺序', () => {
    /**
     * 与 ROUTE_STRATEGY 的区别：那个是枚举，拼错一定是错的；
     * 这里写的是插件 id，有效性取决于目录里实际有什么。
     * 在这里拒绝会让"先配环境变量、再拷插件"变成启动失败。
     */
    expect(() => loadConfig({ RUNTIME_PLUGINS: 'not-installed-yet' })).not.toThrow();
    expect(loadConfig({ RUNTIME_PLUGINS: 'not-installed-yet' }).enabledRuntimePlugins)
      .toEqual(['not-installed-yet']);
  });
});
