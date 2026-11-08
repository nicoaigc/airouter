/**
 * FR-18 / NFR-10：保留期清理调度。
 *
 * 这里验证的是「有没有人按时调它」，不是 SQL 删得对不对
 * （那是 retention-stats.test.ts 的职责）。两者缺一不可。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createRetentionJanitor,
  DEFAULT_CATCH_UP_DELAY_MS,
  DEFAULT_CLEANUP_INTERVAL_MS,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_MAX_CATCH_UP_ROUNDS,
} from '@airouter/app';

/** 不标注返回类型：保留 vi.fn() 的 mock 元数据，便于断言调用参数。 */
function fakeLogger() {
  return { info: vi.fn(), error: vi.fn() };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('FR-18 自动清理调度', () => {
  it('默认首次延迟 60 s、周期 6 h，且启动瞬间不抢 event loop', () => {
    expect(DEFAULT_INITIAL_DELAY_MS).toBe(60_000);
    expect(DEFAULT_CLEANUP_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);
  });

  it('到首次延迟才执行，并按时重复', async () => {
    const cleanup = vi.fn().mockResolvedValue({ truncated: false });
    const log = fakeLogger();
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 1000, intervalMs: 5000,
    });

    expect(cleanup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(cleanup).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(janitor.runs()).toBe(1);
    expect(log.info).toHaveBeenCalledWith(
      { truncated: false, catchUp: false },
      'retention cleanup completed'
    );

    await vi.advanceTimersByTimeAsync(4999);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    janitor.stop();
  });

  it('上一次清理未结束时不重入，结束后才重新计间隔', async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<{ truncated: boolean }>((resolve) => {
      // 本用例只测「不重入」，用 truncated:false 避免混入追赶逻辑；
      // truncated:true 的间隔行为由下面的追赶用例单独覆盖。
      release = () => resolve({ truncated: false });
    });
    const cleanup = vi.fn()
      .mockImplementationOnce(() => pending)
      .mockResolvedValue({ truncated: false });
    const janitor = createRetentionJanitor({
      cleanup, logger: fakeLogger(), initialDelayMs: 100, intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(cleanup).toHaveBeenCalledTimes(1);
    // 清理挂着时跨过多个周期，不能堆出并发 DELETE
    await vi.advanceTimersByTimeAsync(5000);
    expect(cleanup).toHaveBeenCalledTimes(1);

    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(janitor.runs()).toBe(1);
    // 间隔从「上一次结束」起算，不是从启动起算
    await vi.advanceTimersByTimeAsync(999);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    janitor.stop();
  });

  it('清理抛错不冒泡、留痕，并在下一轮继续尝试', async () => {
    const cleanup = vi.fn()
      .mockRejectedValueOnce(new Error('relation does not exist'))
      .mockResolvedValue({ truncated: false });
    const log = fakeLogger();
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 100, intervalMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]?.[0]).toMatchObject({ err: 'relation does not exist' });
    expect(janitor.runs()).toBe(0);

    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(janitor.runs()).toBe(1);
    janitor.stop();
  });

  it('stop 之后不再调度新的清理', async () => {
    const cleanup = vi.fn().mockResolvedValue({ truncated: false });
    const janitor = createRetentionJanitor({
      cleanup, logger: fakeLogger(), initialDelayMs: 100, intervalMs: 100,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(cleanup).toHaveBeenCalledTimes(1);
    janitor.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('非法周期直接拒绝创建，不静默回落', () => {
    expect(() => createRetentionJanitor({
      cleanup: async () => ({}), logger: fakeLogger(), intervalMs: 0,
    })).toThrow(/intervalMs/);
  });
});

/**
 * 2026-11-07 容量缺陷回归：清理速率必须追得上写入速率。
 *
 * 旧版 janitor 完全不消费 `truncated`，被预算截断后照等 15 分钟；
 * 实测 241 RPS 写入下等效清理只有 22 行/s，行数会单调涨到 500 MB。
 * 这组用例锁定「被截断 → 立即追赶 → 清完回落 / 超预算停止」的完整边界。
 */
describe('高吞吐积压追赶', () => {
  it('默认追赶参数是「短间隔 + 有界轮数」', () => {
    expect(DEFAULT_CATCH_UP_DELAY_MS).toBe(250);
    expect(DEFAULT_MAX_CATCH_UP_ROUNDS).toBe(24);
  });

  it('truncated=true 时用短间隔立即追赶，清完后回落常规周期', async () => {
    const cleanup = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockResolvedValueOnce({ truncated: true })
      .mockResolvedValue({ truncated: false });
    const log = { ...fakeLogger(), warn: vi.fn() };
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 100, intervalMs: 10_000,
      catchUpDelayMs: 50,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(janitor.catchUpRounds()).toBe(1);

    await vi.advanceTimersByTimeAsync(49);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(cleanup).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(50);
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(janitor.catchUpRounds()).toBe(0);
    expect(janitor.catchUpExhausted()).toBe(false);

    // 清完积压后必须回到 10 s 常规周期，不能继续 50 ms 疯跑空转。
    await vi.advanceTimersByTimeAsync(50);
    expect(cleanup).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(9_950);
    expect(cleanup).toHaveBeenCalledTimes(4);
    expect(log.info).toHaveBeenCalledWith(
      { rounds: 2 },
      'retention catch-up finished; backlog cleared'
    );
    janitor.stop();
  });

  it('连续追赶轮数用尽后停止并留痕告警，不无限循环', async () => {
    const cleanup = vi.fn().mockResolvedValue({ truncated: true });
    const log = { ...fakeLogger(), warn: vi.fn() };
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 10, intervalMs: 5000,
      catchUpDelayMs: 10, maxCatchUpRounds: 3, maxCatchUpDurationMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(cleanup).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
    expect(cleanup).toHaveBeenCalledTimes(3);
    expect(janitor.catchUpExhausted()).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ rounds: 3, overRounds: true }),
      expect.stringContaining('budget exhausted')
    );
    // 第 3 轮之后回落常规 5000 ms，而不是每 10 ms 再跑。
    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanup).toHaveBeenCalledTimes(3);
    janitor.stop();
  });

  it('墙钟预算用尽后同样停止，避免 DB 变慢时长期霸占 event loop', async () => {
    const cleanup = vi.fn().mockResolvedValue({ truncated: true });
    const log = { ...fakeLogger(), warn: vi.fn() };
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 10, intervalMs: 5000,
      catchUpDelayMs: 10, maxCatchUpRounds: 999, maxCatchUpDurationMs: 25,
    });

    await vi.advanceTimersByTimeAsync(40);
    expect(cleanup).toHaveBeenCalledTimes(4);
    expect(janitor.catchUpExhausted()).toBe(true);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ overTime: true }),
      expect.stringContaining('budget exhausted')
    );
    await vi.advanceTimersByTimeAsync(1000);
    expect(cleanup).toHaveBeenCalledTimes(4);
    janitor.stop();
  });

  it('追赶中途清理失败时重置序列，不卡在半截追赶状态', async () => {
    const cleanup = vi.fn()
      .mockResolvedValueOnce({ truncated: true })
      .mockRejectedValueOnce(new Error('deadlock detected'))
      .mockResolvedValue({ truncated: false });
    const log = { ...fakeLogger(), warn: vi.fn() };
    const janitor = createRetentionJanitor({
      cleanup, logger: log, initialDelayMs: 10, intervalMs: 1000,
      catchUpDelayMs: 10,
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(janitor.catchUpRounds()).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(janitor.catchUpRounds()).toBe(0);
    // 失败后走常规周期，不是短间隔。
    await vi.advanceTimersByTimeAsync(10);
    expect(cleanup).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(990);
    expect(cleanup).toHaveBeenCalledTimes(3);
    janitor.stop();
  });

  it('追赶参数填 0/负数直接拒绝，不能把「有界」变成「无限」', () => {
    const base = {
      cleanup: async () => ({}), logger: fakeLogger(), intervalMs: 100,
    };
    expect(() => createRetentionJanitor({ ...base, catchUpDelayMs: -1 }))
      .toThrow(/catchUpDelayMs/);
    expect(() => createRetentionJanitor({ ...base, maxCatchUpRounds: 0 }))
      .toThrow(/maxCatchUpRounds/);
    expect(() => createRetentionJanitor({ ...base, maxCatchUpDurationMs: 0 }))
      .toThrow(/maxCatchUpDurationMs/);
  });
});
