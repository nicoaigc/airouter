/**
 * 插件更新检查的每日调度。
 *
 * ── 为什么不写在 update-routes 里 ──
 * 那边已经负责"怎么查"，这里只负责"什么时候查"。两件事的测试方式完全不同：
 * 调度逻辑用注入时钟推进，检查逻辑用 mock fetch；放在一起会让每组测试
 * 都得替对方准备一堆无关夹具。
 *
 * ── 四条约束（与 retention-janitor 同一套经验）──
 *  ① 递归 setTimeout，不用 setInterval：检查是异步的，interval 会在上一轮
 *     没结束时再发一次，两轮上游请求叠起来正是限流的原因。
 *  ② unref：定时器不能让进程关不掉。
 *  ③ 异常就地吞掉并留痕：上游挂了不该影响网关；但静默会让"以为在查其实没查"。
 *  ④ 重启不重复查：启动时读上次检查时间，距上次不足一个周期就等剩余时间。
 *     本地网关经常一天重启多次，每次重启都查会白打上游。
 */
export interface PluginUpdateSchedulerOptions {
  /** 执行一次检查（由调用方注入，内部负责落库） */
  run: () => Promise<void>;
  logger: {
    info: (obj: Record<string, unknown>, msg: string) => void;
    error: (obj: Record<string, unknown>, msg: string) => void;
  };
  /** 从未检查过时，启动后多久跑第一轮。默认 60 s，避开冷启动。 */
  initialDelayMs?: number;
  /** 常规周期，默认 24 h。 */
  intervalMs?: number;
  /** 读上次检查时间；读不到就按首次延迟走。 */
  lastCheckAt?: () => Promise<Date | null>;
  /** 注入时钟，便于测试 */
  now?: () => number;
}

export interface PluginUpdateScheduler {
  start: () => Promise<void>;
  stop: () => void;
  /** 成功的执行次数（失败不计入） */
  runs: () => number;
}

export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_UPDATE_CHECK_INITIAL_DELAY_MS = 60_000;

export function createPluginUpdateScheduler(
  opts: PluginUpdateSchedulerOptions,
): PluginUpdateScheduler {
  const now = opts.now ?? Date.now;
  const interval = opts.intervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS;
  const initial = opts.initialDelayMs ?? DEFAULT_UPDATE_CHECK_INITIAL_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let succeeded = 0;

  function schedule(delay: number): void {
    if (stopped) return;
    timer = setTimeout(() => void tick(), Math.max(0, delay));
    /** 后台任务不能阻止进程退出 */
    timer.unref?.();
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await opts.run();
      succeeded += 1;
    } catch (e) {
      opts.logger.error(
        { err: e instanceof Error ? e.message : String(e) },
        'plugin update check failed; will retry next cycle',
      );
    } finally {
      /** 失败也要排下一轮，否则一次上游故障就永久停止检查 */
      schedule(interval);
    }
  }

  return {
    async start(): Promise<void> {
      let delay = initial;
      if (opts.lastCheckAt) {
        try {
          const last = await opts.lastCheckAt();
          if (last) {
            const remaining = interval - (now() - last.getTime());
            if (remaining > 0) delay = remaining;
          }
        } catch {
          /* 读不到上次时间就按首次延迟走，不因记账表异常而彻底不检查 */
        }
      }
      schedule(delay);
    },
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
    runs: () => succeeded,
  };
}
