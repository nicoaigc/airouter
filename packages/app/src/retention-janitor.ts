/**
 * 保留期自动清理调度（FR-18「聚合表必须有清理任务」/ 需求方 2026-11-07 容量裁决）。
 *
 * ── 为什么单独一个文件 ──
 * 原先 `cleanupExpired` 只有手动 POST 端点：能力在，但没人定时调它，
 * 数据会一直涨到磁盘满。管理 API 不该承担「记得手工点一下」的职责。
 *
 * ── 为什么必须有「追赶」──
 * 单轮清理有批次预算与墙钟预算，超量时返回 `truncated: true`。
 * 旧版只把这个值返回给手动端点，调度器看完就照常等下一个周期，
 * 于是突发高吞吐下积压会越滚越大：实测 241 RPS 写入、15 min 周期、
 * 每轮只删 2 万行，等效清理 22 行/s，只有写入速率的 1/11，
 * 按实测 459.6 B/行约 1.4 小时就能把表推到 500 MB。
 * 「有预算的清理」必须配「预算用尽就尽快再来一轮」，否则预算等于放弃清理。
 *
 * 五条容易被忽略的约束：
 *
 *  ① **递归 setTimeout，不用 setInterval**。清理是异步的，setInterval
 *     会在上一次还没结束时再发一次，堆积出多个并发 DELETE。递归调度
 *     保证「上一次结束之后才开始计下一轮的间隔」。
 *
 *  ② **追赶有界（C5）**。连续追赶轮数、总墙钟时长都有硬上限，
 *     达到上限就回落常规周期并留痕告警，由人接管 —— 不允许无限循环。
 *
 *  ③ **unref()**。清理任务不能阻止进程退出；否则 SIGTERM 后进程会
 *     因为一个很久以后的 timer 而挂着不走。
 *
 *  ④ **异常就地吞掉并留痕**。清理失败不该让网关崩，更不能让 unhandled
 *     rejection 冒泡到事件循环；但也不能静默，否则「以为在清其实没清」。
 *     失败时同时重置追赶序列，避免卡在半截状态。
 *
 *  ⑤ **失败/成功都要明确下一轮间隔**。把 nextDelay 算清楚再 schedule，
 *     不在 finally 里无条件用常规周期 —— 那会悄悄吃掉追赶。
 *
 * NFR-19：后台任务不得进入推理请求热路径。这里只负责「什么时候发起」，
 * 真正的 DELETE 在 storage 层分批 + 单批上限 + 最大批数，且有首次延迟，
 * 避免冷启动瞬间与首批请求抢 event loop。
 */
export interface RetentionJanitorLogger {
  info: (obj: Record<string, unknown>, msg: string) => void;
  /** 可选：追赶预算耗尽属于需要人关注的告警，但没有 warn 的环境也要能跑。 */
  warn?: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
}

export interface RetentionJanitorOptions {
  /** 执行一次清理。注入函数而非 db，让调度逻辑不依赖存储实现，也便于测试。 */
  cleanup: () => Promise<{ truncated?: boolean }>;
  logger: RetentionJanitorLogger;
  /** 首次执行延迟，默认 60 s：避开启动后的第一批请求。 */
  initialDelayMs?: number;
  /** 常规周期间隔，默认 6 h；服务入口会显式传配置值（默认 1 min）。 */
  intervalMs?: number;
  /** `truncated: true` 时改用这个短间隔立即追赶，默认 250 ms。 */
  catchUpDelayMs?: number;
  /** 连续追赶轮数上限，默认 24（24 × 5 万行 = 120 万行，够吃掉一次突发积压）。 */
  maxCatchUpRounds?: number;
  /** 一轮追赶的总墙钟上限 ms，默认 30 s，防止 DB 变慢时长期霸占 event loop。 */
  maxCatchUpDurationMs?: number;
  /** 注入时钟，便于测试；返回毫秒时间戳。 */
  now?: () => number;
}

export interface RetentionJanitor {
  stop: () => void;
  /** 成功执行次数（观测与测试用；失败不计入）。 */
  runs: () => number;
  /** 当前已连续追赶的轮数，0 表示处于常规周期。 */
  catchUpRounds: () => number;
  /** 是否曾因预算耗尽而放弃追赶（人工接管信号）。 */
  catchUpExhausted: () => boolean;
}

export const DEFAULT_INITIAL_DELAY_MS = 60_000;
export const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_CATCH_UP_DELAY_MS = 250;
export const DEFAULT_MAX_CATCH_UP_ROUNDS = 24;
export const DEFAULT_MAX_CATCH_UP_DURATION_MS = 30_000;

export function createRetentionJanitor(opts: RetentionJanitorOptions): RetentionJanitor {
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const intervalMs = opts.intervalMs ?? DEFAULT_CLEANUP_INTERVAL_MS;
  const catchUpDelayMs = opts.catchUpDelayMs ?? DEFAULT_CATCH_UP_DELAY_MS;
  const maxCatchUpRounds = opts.maxCatchUpRounds ?? DEFAULT_MAX_CATCH_UP_ROUNDS;
  const maxCatchUpDurationMs = opts.maxCatchUpDurationMs ?? DEFAULT_MAX_CATCH_UP_DURATION_MS;
  const clock = opts.now ?? (() => Date.now());

  if (!Number.isFinite(intervalMs) || intervalMs < 1) {
    throw new Error(`intervalMs must be >= 1, got ${intervalMs}`);
  }
  // 追赶参数同样要校验：显式填 0 会让「有界」变成「无限」，比不填更危险。
  if (!Number.isFinite(catchUpDelayMs) || catchUpDelayMs < 0) {
    throw new Error(`catchUpDelayMs must be >= 0, got ${catchUpDelayMs}`);
  }
  if (!Number.isInteger(maxCatchUpRounds) || maxCatchUpRounds < 1) {
    throw new Error(`maxCatchUpRounds must be >= 1, got ${maxCatchUpRounds}`);
  }
  if (!Number.isFinite(maxCatchUpDurationMs) || maxCatchUpDurationMs < 1) {
    throw new Error(`maxCatchUpDurationMs must be >= 1, got ${maxCatchUpDurationMs}`);
  }

  let stopped = false;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let successRuns = 0;
  let consecutiveCatchUps = 0;
  let catchUpStartedAt: number | undefined;
  let exhausted = false;

  const schedule = (ms: number): void => {
    if (stopped) return;
    timer = setTimeout(() => void tick(), ms);
    // 假定时器 / 非 Node 运行时可能没有 unref，做能力检测而不是硬调。
    const maybe = timer as unknown as { unref?: () => void };
    if (typeof maybe.unref === 'function') maybe.unref();
  };

  const resetCatchUp = (): void => {
    consecutiveCatchUps = 0;
    catchUpStartedAt = undefined;
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (inFlight) {
      // 理论上递归调度不会发生，但手动触发或时钟回拨时仍要守住不重入。
      schedule(intervalMs);
      return;
    }
    inFlight = true;
    let nextDelay = intervalMs;
    try {
      const result = await opts.cleanup();
      successRuns += 1;
      opts.logger.info(
        { truncated: result.truncated ?? false, catchUp: consecutiveCatchUps > 0 },
        'retention cleanup completed'
      );

      if (result.truncated === true) {
        const now = clock();
        if (catchUpStartedAt === undefined) catchUpStartedAt = now;
        consecutiveCatchUps += 1;

        const overRounds = consecutiveCatchUps >= maxCatchUpRounds;
        const overTime = now - catchUpStartedAt >= maxCatchUpDurationMs;
        if (overRounds || overTime) {
          // 人工接管点：预算用完仍有积压，说明写入持续高于清理能力。
          // 留痕后回落常规周期，绝不无限重跑。
          exhausted = true;
          const warn = opts.logger.warn ?? opts.logger.info;
          warn(
            { rounds: consecutiveCatchUps, overRounds, overTime, intervalMs },
            'retention catch-up budget exhausted; falling back to normal interval'
          );
          resetCatchUp();
          nextDelay = intervalMs;
        } else {
          nextDelay = catchUpDelayMs;
        }
      } else {
        if (consecutiveCatchUps > 0) {
          opts.logger.info(
            { rounds: consecutiveCatchUps },
            'retention catch-up finished; backlog cleared'
          );
        }
        resetCatchUp();
        exhausted = false;
        nextDelay = intervalMs;
      }
    } catch (err) {
      // 只记 message：错误对象里可能带 SQL 与参数，日志白名单不该被绕过。
      opts.logger.error(
        { err: err instanceof Error ? err.message : String(err) },
        'retention cleanup failed; will retry next interval'
      );
      resetCatchUp();
      nextDelay = intervalMs;
    } finally {
      inFlight = false;
      schedule(nextDelay);
    }
  };

  schedule(initialDelayMs);

  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    },
    runs: () => successRuns,
    catchUpRounds: () => consecutiveCatchUps,
    catchUpExhausted: () => exhausted,
  };
}
