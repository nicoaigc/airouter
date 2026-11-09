/**
 * 候选过滤：把「熔断跳过」与「降级放行」的判定集中到一处。
 *
 * ── 为什么要单独成文件 ──
 * 非流式路径用 `tryCandidates`，流式路径是手写循环，两处都要做同样的
 * 「先分离可用/被跳过，全部跳过时降级放行一个」的判定。
 * 如果各写一遍，迟早有一边漏掉降级逻辑 —— 而漏掉的后果是
 * 「单 Key + 刚熔断时直接 503，一次都没试」，用户看到的是完全没有理由的失败。
 *
 * 抽成纯函数后，两条路径共用同一份语义，且能单独测。
 */
import type { CircuitBreaker, ExpandedCandidate } from '@airouter/core';

export interface FilteredCandidates<T extends ExpandedCandidate> {
  /** 可以真正尝试的候选（含降级放行的那一个） */
  passable: T[];
  /** 因熔断被跳过的原因，供日志/503 details 使用 */
  skipped: Array<{
    candidate: T;
    kind: 'skipped';
    reason: string;
  }>;
  /** 本次是否发生了降级放行（全部候选都被跳过） */
  degraded: boolean;
}

/**
 * 按熔断状态过滤候选，并在「全部被跳过」时降级放行一个。
 *
 * ── 降级放行是在修一个真实退化 ──
 * 熔断策略改成「失败一次即冻结」后出现副作用：幂等重试（同键再试）时，
 * 第一次失败把唯一 Key 冻了 60 秒，第二次「所有候选都被跳过」→ 直接 503，
 * 一次上游都没打。用户明确在等结果，连试都不试就拒绝是荒谬的。
 *
 * **熔断的意义是「不要反复打」，不是「一次都不许打」。**
 * 所以全部被跳过时放行最后一个（优先级最低/负载最轻）做 best-effort 探测：
 * 成功则熔断器立即恢复（`recordSuccess` 对 open 态的处理），
 * 失败也只是维持冻结，代价仅一次往返。
 */
export function filterByCircuit<T extends ExpandedCandidate>(
  candidates: T[],
  breaker: CircuitBreaker,
  opts: { allowFallbackWhenAllSkipped?: boolean } = {},
): FilteredCandidates<T> {
  const allowDegraded = opts.allowFallbackWhenAllSkipped ?? true;
  const passable: T[] = [];
  const skipped: FilteredCandidates<T>['skipped'] = [];

  for (const c of candidates) {
    const decision = breaker.decide(c.keyPk, c.realModel);
    if (decision.allow) {
      passable.push(c);
      continue;
    }
    const left = decision.retryAfterMs && decision.retryAfterMs > 0
      ? ` (~${Math.ceil(decision.retryAfterMs / 1000)}s left)`
      : '';
    skipped.push({
      candidate: c,
      kind: 'skipped',
      reason: decision.reason === 'probe_in_flight'
        ? 'circuit half-open: another probe is in flight'
        : `circuit open${left}`,
    });
  }

  if (passable.length === 0 && skipped.length > 0 && allowDegraded) {
    const pick = skipped[skipped.length - 1]!;
    /**
     * 保留被跳过的原因，另外追加一条「降级尝试」记录。
     *
     * 两条都要留：前者说明「它本来不该被用」（运维需要知道熔断生效了），
     * 后者说明「我们仍然用了它」（否则看日志会以为代码有 bug）。
     */
    skipped.push({
      candidate: pick.candidate,
      kind: 'skipped',
      reason: 'degraded: all candidates skipped, trying anyway',
    });
    passable.push(pick.candidate);
    return { passable, skipped, degraded: true };
  }

  return { passable, skipped, degraded: false };
}
