import { performance } from 'node:perf_hooks';

/** Q-10 / NFR-14：M0 只建立采集样本，阈值仍为「估算，待 spike 校准」。 */
export interface LagMonitor {
  samples(): number[];
  percentile(p: number): number;
  stop(): void;
}

/**
 * 环形缓冲：常驻进程按 100 ms 采样，一天就是 86.4 万个样本。
 * 用无界数组会持续吃内存（评审 RV-14 实测），故固定容量，只保留最近 windowSize 个。
 */
export function createLagMonitor(intervalMs = 100, windowSize = 600): LagMonitor {
  const ring: number[] = [];
  let cursor = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    ring[cursor % windowSize] = Math.max(0, now - last - intervalMs);
    cursor += 1;
    last = now;
  }, intervalMs);
  timer.unref();

  const snapshot = (): number[] => (cursor < windowSize ? ring.slice(0, cursor) : [...ring]);

  return {
    samples: snapshot,
    percentile(p) {
      const values = snapshot();
      if (values.length === 0) return 0;
      const sorted = [...values].sort((a, b) => a - b);
      const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
      return sorted[Math.max(0, idx)] ?? 0;
    },
    stop: () => clearInterval(timer),
  };
}
