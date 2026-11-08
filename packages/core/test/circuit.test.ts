/**
 * 熔断状态机（FR-14）。
 *
 * 重点验证两件容易被写错的事：
 *  1. Half-Open 的**单探测闸门**在并发下真的只放 1 个
 *  2. 非瞬时错误（401）**不**计入熔断，且不会把探测权永久锁死
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { createCircuitBreaker, classifyError, DEFAULT_CIRCUIT_POLICY } from '@airouter/core';

const KEY = 'key-1';
const MODEL = 'model-a';

let breaker: ReturnType<typeof createCircuitBreaker>;

beforeEach(() => {
  breaker = createCircuitBreaker({ failureThreshold: 3, openDurationMs: 1000, successThreshold: 1 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('A. 错误分级（避免把配置错误当上游故障）', () => {
  it.each([
    ['timeout', undefined, 'transient'],
    ['network', undefined, 'transient'],
    ['too_large', undefined, 'transient'],
    ['http_5xx', 500, 'transient'],
    ['http_5xx', 502, 'transient'],
    ['rate_limited', 429, 'transient'],
    ['http_4xx', 401, 'auth'],
    ['http_4xx', 403, 'auth'],
    ['http_4xx', 400, 'bad_request'],
    ['http_4xx', 404, 'bad_request'],
    ['http_4xx', 422, 'bad_request'],
  ] as Array<[string, number | undefined, string]>)(
    '%s / %s → %s',
    (kind, status, expected) => {
      expect(classifyError(kind, status)).toBe(expected);
    }
  );

  it('408 虽在 4xx 范围但属于瞬时错误', () => {
    expect(classifyError('http_4xx', 408)).toBe('transient');
  });
});

describe('B. Closed → Open', () => {
  it('初始为 closed 且允许通过', () => {
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(true);
    expect(d.status).toBe('closed');
  });

  it('连续失败达到阈值 → open，随后拒绝', () => {
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(false);
    expect(d.reason).toBe('circuit_open');
    expect(d.status).toBe('open');
  });

  it('成功会把失败计数清零，不会因"历史累计"误熔断', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordSuccess(KEY, MODEL);
    breaker.recordFailure(KEY, MODEL, 'transient');
    // 若计数未清零，此时已达 3；清零后应为 1
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.snapshot(KEY, MODEL).failures).toBe(1);
  });

  it('非瞬时错误不累计：10 次 401 也不熔断', () => {
    for (let i = 0; i < 10; i += 1) breaker.recordFailure(KEY, MODEL, 'auth');
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(true);
    expect(d.status).toBe('closed');
  });

  it('按 (keyPk, model) 隔离：一个候选熔断不影响另一个', () => {
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    expect(breaker.decide(KEY, MODEL).allow).toBe(false);
    expect(breaker.decide('key-2', MODEL).allow).toBe(true);
    expect(breaker.decide(KEY, 'model-b').allow).toBe(true);
  });
});

describe('C. Open → Half-Open（惰性转移）', () => {
  it('冷却期未到仍是 open', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(500);
    expect(breaker.decide(KEY, MODEL).status).toBe('open');
  });

  it('冷却期到 → half_open，且放行 1 个探测', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(1000);
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(true);
    expect(d.status).toBe('half_open');
  });
});

describe('D. Half-Open 单探测闸门（并发只放 1 个）', () => {
  it('连续 10 次 decide 只有第 1 个被放行', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(1000);

    const decisions = Array.from({ length: 10 }, () => breaker.decide(KEY, MODEL));
    const allowed = decisions.filter((d) => d.allow);
    expect(allowed).toHaveLength(1);
    expect(allowed[0]?.status).toBe('half_open');

    // 其余 9 个都应以 probe_in_flight 被拒
    const rejected = decisions.filter((d) => !d.allow);
    expect(rejected).toHaveLength(9);
    expect(rejected.every((d) => d.reason === 'probe_in_flight')).toBe(true);
  });

  it('探测成功后回到 closed，闸门随之释放', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(1000);

    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    breaker.recordSuccess(KEY, MODEL);

    const after = breaker.decide(KEY, MODEL);
    expect(after.status).toBe('closed');
    expect(after.allow).toBe(true);
  });

  it('探测遇到瞬时错误 → 立刻回 open 并重新计时', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(1000);
    breaker.decide(KEY, MODEL);
    breaker.recordFailure(KEY, MODEL, 'transient');

    expect(breaker.snapshot(KEY, MODEL).status).toBe('open');
    // 重新计时：再过一半冷却期仍不应放行
    vi.advanceTimersByTime(500);
    expect(breaker.decide(KEY, MODEL).allow).toBe(false);
  });

  it('探测遇到 401（非瞬时）不会把闸门永久锁死', () => {
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    vi.advanceTimersByTime(1000);

    // 抢到探测权
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    // 探测失败但是认证错误
    breaker.recordFailure(KEY, MODEL, 'auth');

    /**
     * 这是本文件最重要的一条断言：
     * 若 probeInFlight 没被还回去，这条候选将永远拒绝服务且无任何恢复路径。
     * 正确行为是：仍处于 half_open，但闸门已释放，下一次可以再探测。
     */
    const next = breaker.decide(KEY, MODEL);
    expect(next.allow).toBe(true);
    expect(next.status).toBe('half_open');
  });
});

describe('E. 重置与观察', () => {
  it('reset 单个 (key, model) 只清那一个', () => {
    for (let i = 0; i < 3; i += 1) {
      breaker.recordFailure(KEY, MODEL, 'transient');
      breaker.recordFailure('key-2', MODEL, 'transient');
    }
    breaker.reset(KEY, MODEL);
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.decide('key-2', MODEL).allow).toBe(false);
  });

  it('reset 单 key 清掉它的所有 model', () => {
    for (let i = 0; i < 3; i += 1) {
      breaker.recordFailure(KEY, 'm1', 'transient');
      breaker.recordFailure(KEY, 'm2', 'transient');
    }
    breaker.reset(KEY);
    expect(breaker.decide(KEY, 'm1').allow).toBe(true);
    expect(breaker.decide(KEY, 'm2').allow).toBe(true);
  });

  it('reset 无参清空全部（测试隔离用）', () => {
    for (let i = 0; i < 3; i += 1) breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.reset();
    expect(breaker.size()).toBe(0);
  });

  it('默认策略阈值合理（不会 1 次失败就熔断）', () => {
    expect(DEFAULT_CIRCUIT_POLICY.failureThreshold).toBeGreaterThan(1);
    expect(DEFAULT_CIRCUIT_POLICY.openDurationMs).toBeGreaterThan(1000);
  });
});
