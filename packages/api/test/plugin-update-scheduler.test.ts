/**
 * 插件更新检查的每日调度。
 *
 * ── 这组用例钉的是「什么时候不该查」──
 * 每天一次听着简单，实际最容易出错的是两个方向：
 *   · 同一天重启几次，每次都查 → 白打上游，还容易被限流误判成 unknown
 *   · 上游一次失败后不再排下一轮 → 从此再也不更新，且没人发现
 * 所以用注入时钟把"时间"变成可推进的变量，精确断言轮次。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPluginUpdateScheduler } from '../src/plugin-update-scheduler';

const logger = { info: vi.fn(), error: vi.fn() };

beforeEach(() => {
  vi.useFakeTimers();
  logger.info.mockClear();
  logger.error.mockClear();
});
afterEach(() => { vi.useRealTimers(); });

describe('每日检查调度', () => {
  it('首次延迟后才跑；一个周期内只跑一次', async () => {
    const run = vi.fn(async () => {});
    const s = createPluginUpdateScheduler({
      run, logger, initialDelayMs: 100, intervalMs: 1000,
    });
    await s.start();

    await vi.advanceTimersByTimeAsync(99);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(999);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it('检查失败留痕，但仍排下一轮（一次故障不能永久停掉检查）', async () => {
    const run = vi.fn(async () => { throw new Error('upstream down'); });
    const s = createPluginUpdateScheduler({
      run, logger, initialDelayMs: 10, intervalMs: 100,
    });
    await s.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(1);
    expect(s.runs()).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });

  it('stop 之后不再触发', async () => {
    const run = vi.fn(async () => {});
    const s = createPluginUpdateScheduler({
      run, logger, initialDelayMs: 10, intervalMs: 100,
    });
    await s.start();
    s.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(run).not.toHaveBeenCalled();
  });

  it('重启时距上次不足 24h：等剩余时间，不重复查', async () => {
    const run = vi.fn(async () => {});
    const s = createPluginUpdateScheduler({
      run, logger,
      initialDelayMs: 10,
      intervalMs: 1000,
      now: () => Date.now(),
      lastCheckAt: async () => new Date(Date.now() - 400),
    });
    await s.start();

    await vi.advanceTimersByTimeAsync(599);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop();
  });

  it('从未检查过时按首次延迟走', async () => {
    const run = vi.fn(async () => {});
    const s = createPluginUpdateScheduler({
      run, logger, initialDelayMs: 10, intervalMs: 1000,
      lastCheckAt: async () => null,
    });
    await s.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop();
  });
});
