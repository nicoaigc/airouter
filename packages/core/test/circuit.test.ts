/**
 * 熔断状态机（FR-14）—— 分级冻结 + 指数退避。
 *
 * ── 这版测试为什么整体重写 ──
 * 策略本身变了，旧断言已经不代表正确行为。最典型的两条：
 *
 *  旧：「连续失败达到阈值 5 次 → 才 open」+「非瞬时错误不累计，10 次 401 也不熔断」
 *  新：「**第 1 次失败就 open**」+「401 冻结 1 小时」（对齐原项目）
 *
 * 为什么这个改动是对的：旧策略下，一个正在抽风的 Key 会被**连打 5 次**
 * 才被保护起来，每次都让用户多等一个超时；30 秒后又自动半开，
 * 而供应商抖动周期常常是分钟级 —— 于是「半开→又失败→再冻 30 秒」反复循环，
 * 用户侧表现为「一直在断」。新策略第 1 次失败就休息 60 秒起，且按类型分级。
 *
 * 仍然重点验证两件容易被写错的事：
 *  1. Half-Open 的**单探测闸门**在并发下真的只放 1 个
 *  2. 探测失败后闸门必须释放，不能把候选永久锁死
 */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  createCircuitBreaker,
  classifyError,
  freezeMsFor,
  DEFAULT_CIRCUIT_POLICY,
  FREEZE_DURATIONS,
  BACKOFF_SCHEDULE_MS,
  circuitPolicyFromConfig,
  DEFAULT_CIRCUIT_CONFIG,
  type CircuitPolicyConfig,
} from '@airouter/core';

const KEY = 'key-1';
const MODEL = 'model-a';

let breaker: ReturnType<typeof createCircuitBreaker>;

beforeEach(() => {
  // 用真实的默认策略，不再自定义阈值 —— 否则测的不是生产行为
  breaker = createCircuitBreaker();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('A. 错误分级（冻结时长要匹配错误的可恢复性）', () => {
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

describe('B. 冻结时长阶梯（对齐原项目 _FREEZE_DURATIONS / _BACKOFF_SCHEDULE）', () => {
  it('第 1 次瞬时失败 → 60s（不是等攒够 5 次）', () => {
    expect(freezeMsFor('transient', 1)).toBe(60_000);
  });

  it('第 2/3/4/5 次 → 60/120/240/480s', () => {
    expect(freezeMsFor('transient', 2)).toBe(60_000);
    expect(freezeMsFor('transient', 3)).toBe(120_000);
    expect(freezeMsFor('transient', 4)).toBe(240_000);
    expect(freezeMsFor('transient', 5)).toBe(480_000);
  });

  it('第 6 次起封顶在阶梯末档（480s）', () => {
    expect(freezeMsFor('transient', 6)).toBe(480_000);
    // 超出阶梯后继续翻倍，但被升级封顶 1h 拦住
    expect(freezeMsFor('transient', 7)).toBeLessThanOrEqual(FREEZE_DURATIONS.transient * 60);
  });

  it('auth 错误 → 1 小时且不参与指数退避', () => {
    expect(freezeMsFor('auth', 1)).toBe(60 * 60_000);
    // 连续多次也是 1h，不翻倍 —— 因为重试永远不会好
    expect(freezeMsFor('auth', 5)).toBe(60 * 60_000);
  });

  it('bad_request → 30 分钟且不参与指数退避', () => {
    expect(freezeMsFor('bad_request', 1)).toBe(30 * 60_000);
    expect(freezeMsFor('bad_request', 5)).toBe(30 * 60_000);
  });

  it('client（无法归因）→ 0，不冻结', () => {
    expect(freezeMsFor('client', 1)).toBe(0);
  });

  it('常量与原项目数值一致（防止后续被随手改掉）', () => {
    expect(FREEZE_DURATIONS.bad_request).toBe(30 * 60_000);
    expect(FREEZE_DURATIONS.auth).toBe(60 * 60_000);
    expect(FREEZE_DURATIONS.transient).toBe(60_000);
    expect([...BACKOFF_SCHEDULE_MS]).toEqual([60_000, 120_000, 240_000, 480_000, 480_000]);
    expect(DEFAULT_CIRCUIT_POLICY.failureThreshold).toBe(10);
  });
});

describe('C. 核心行为变化：第 1 次失败就冻结', () => {
  it('初始为 closed 且允许通过', () => {
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.snapshot(KEY, MODEL).status).toBe('closed');
  });

  it('**一次**瞬时失败就 open（旧策略要 5 次，这正是"经常断"的根因之一）', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(false);
    expect(d.status).toBe('open');
    // 冻结约 60s
    expect(d.retryAfterMs).toBeGreaterThan(55_000);
    expect(d.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('连续多次失败会让冻结时长指数增长（不是永远 30 秒）', () => {
    breaker.recordFailure(KEY, MODEL, 'transient'); // 1 → 60s
    const first = breaker.snapshot(KEY, MODEL).frozenForMs!;

    breaker.recordFailure(KEY, MODEL, 'transient'); // 2 → 60s
    breaker.recordFailure(KEY, MODEL, 'transient'); // 3 → 120s
    const third = breaker.snapshot(KEY, MODEL).frozenForMs!;

    // 第 3 次的冻结时长应明显大于第 1 次
    expect(third).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(110_000);
  });

  it('成功会把失败计数清零，不会因"历史累计"越冻越久', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordFailure(KEY, MODEL, 'transient');
    expect(breaker.snapshot(KEY, MODEL).failures).toBe(2);

    breaker.recordSuccess(KEY, MODEL);
    expect(breaker.snapshot(KEY, MODEL).failures).toBe(0);
    expect(breaker.snapshot(KEY, MODEL).status).toBe('closed');
  });

  it('401 也会冻结，且时长是 1 小时（旧策略完全不计数，等于每次都在白试）', () => {
    breaker.recordFailure(KEY, MODEL, 'auth');
    const d = breaker.decide(KEY, MODEL);
    expect(d.allow).toBe(false);
    expect(d.retryAfterMs).toBeGreaterThan(59 * 60_000);
  });

  it('client 类错误不冻结（否则会把正常 Key 误关）', () => {
    breaker.recordFailure(KEY, MODEL, 'client');
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.snapshot(KEY, MODEL).status).toBe('closed');
  });

  it('按 (keyPk, model) 隔离：一个候选熔断不影响另一个', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expect(breaker.decide(KEY, MODEL).allow).toBe(false);
    expect(breaker.decide('key-2', MODEL).allow).toBe(true);
    expect(breaker.decide(KEY, 'model-b').allow).toBe(true);
  });
});

describe('D. 半开态与单探测闸门', () => {
  /** 把时间推进到冻结到期 */
  function expireFreeze(): void {
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 61_000);
  }

  it('冻结未到时仍是 open', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 30_000);
    expect(breaker.decide(KEY, MODEL).status).toBe('open');
    expect(breaker.decide(KEY, MODEL).allow).toBe(false);
  });

  it('冻结到期 → half_open，且只放行 1 个探测', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expireFreeze();

    const first = breaker.decide(KEY, MODEL);
    expect(first.allow).toBe(true);
    expect(first.status).toBe('half_open');

    // 后续请求被"探测在途"挡住
    const second = breaker.decide(KEY, MODEL);
    expect(second.allow).toBe(false);
    expect(second.reason).toBe('probe_in_flight');
  });

  it('并发 10 次 decide 只有第 1 个被放行（同步闸门不可被 await 打断）', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expireFreeze();

    const allowed = Array.from({ length: 10 }, () => breaker.decide(KEY, MODEL).allow);
    expect(allowed.filter(Boolean)).toHaveLength(1);
    expect(allowed[0]).toBe(true);
  });

  it('探测成功后回到 closed，闸门随之释放', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expireFreeze();

    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    breaker.recordSuccess(KEY, MODEL);

    expect(breaker.snapshot(KEY, MODEL).status).toBe('closed');
    // 闸门释放后可以再次放行多个
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
  });

  it('探测遇到瞬时错误 → 立刻回 open，且冻结时长按失败次数增长', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expireFreeze();
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);

    breaker.recordFailure(KEY, MODEL, 'transient');
    const s = breaker.snapshot(KEY, MODEL);
    expect(s.status).toBe('open');
    expect(s.failures).toBe(2);
  });

  it('探测遇到 401 不会把闸门永久锁死', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    expireFreeze();
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);

    // 401 → 冻 1 小时，但闸门必须释放（否则这个候选再无出口）
    breaker.recordFailure(KEY, MODEL, 'auth');
    const d = breaker.decide(KEY, MODEL);
    expect(d.reason).toBe('circuit_open');
    // 不是 probe_in_flight —— 说明闸门已释放，只是被新冻结挡住
    expect(d.reason).not.toBe('probe_in_flight');
  });
});

describe('E. 运维可见性与重置', () => {
  it('listOpen 只列出被冻的条目，并给出剩余等待时间', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordFailure('key-2', MODEL, 'auth');
    // 未失败的不出现
    breaker.decide('key-3', MODEL);

    const open = breaker.listOpen();
    expect(open).toHaveLength(2);
    expect(open.every((o) => o.status === 'open')).toBe(true);
    expect(open.every((o) => o.retryAfterMs > 0)).toBe(true);
    // 401 的等待时间应远大于瞬时错误
    const authOne = open.find((o) => o.key.startsWith('key-2'))!;
    const transientOne = open.find((o) => o.key.startsWith(KEY))!;
    expect(authOne.retryAfterMs).toBeGreaterThan(transientOne.retryAfterMs);
  });

  it('listOpen 带上失败原因与冻结时间，供管理面解释"为什么被冻"', () => {
    breaker.recordFailure(KEY, MODEL, 'bad_request', { kind: 'http_4xx', statusCode: 402 });
    const [entry] = breaker.listOpen();
    expect(entry!.lastErrorClass).toBe('bad_request');
    expect(entry!.lastErrorKind).toBe('http_4xx');
    expect(entry!.lastStatusCode).toBe(402);
    expect(entry!.frozenAt).not.toBeNull();
    expect(entry!.lastFailedAt).not.toBeNull();
    expect(entry!.frozenAt).toBe(entry!.lastFailedAt);
  });

  it('reset 单个 (key, model) 只清那一个', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordFailure(KEY, 'model-b', 'transient');
    breaker.reset(KEY, MODEL);
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.decide(KEY, 'model-b').allow).toBe(false);
  });

  it('reset 单 key 清掉它的所有 model', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.recordFailure(KEY, 'model-b', 'transient');
    breaker.reset(KEY);
    expect(breaker.decide(KEY, MODEL).allow).toBe(true);
    expect(breaker.decide(KEY, 'model-b').allow).toBe(true);
  });

  it('reset 无参清空全部（测试隔离用）', () => {
    breaker.recordFailure(KEY, MODEL, 'transient');
    breaker.reset();
    expect(breaker.size()).toBe(0);
  });
});

describe('G. 账户级熔断策略配置', () => {
  const config = (over: Partial<CircuitPolicyConfig> = {}): CircuitPolicyConfig => ({
    ...DEFAULT_CIRCUIT_CONFIG, ...over,
  });

  it('默认秒制配置展开后与全局默认策略等价', () => {
    const p = circuitPolicyFromConfig(DEFAULT_CIRCUIT_CONFIG);
    expect(p.enabled).toBe(true);
    expect(p.freezeDurations.transient).toBe(FREEZE_DURATIONS.transient);
    expect([...p.backoffScheduleMs]).toEqual([...BACKOFF_SCHEDULE_MS]);
    expect(p.escalationFreezeMs).toBe(DEFAULT_CIRCUIT_POLICY.escalationFreezeMs);
    expect(freezeMsFor('transient', 3, p)).toBe(freezeMsFor('transient', 3));
  });

  it('改了基础冻结秒数，退避阶梯按同一基数等比放大', () => {
    const p = circuitPolicyFromConfig(config({
      transientFreezeSeconds: 300, failureThreshold: 100, escalationFreezeSeconds: 3600,
    }));
    expect([...p.backoffScheduleMs]).toEqual([300_000, 600_000, 1_200_000, 2_400_000, 2_400_000]);
    // 若沿用默认阶梯，第 2 次会比第 1 次还短 —— 这里必须单调不减
    expect(freezeMsFor('transient', 2, p)).toBeGreaterThanOrEqual(freezeMsFor('transient', 1, p));
  });

  it('升级阈值真正生效：达到阈值后直接跳到封顶冻结', () => {
    const p = circuitPolicyFromConfig(config({
      transientFreezeSeconds: 60, failureThreshold: 3, escalationFreezeSeconds: 600,
    }));
    // 第 1、2 次都是 60s（阶梯索引从 failures-2 开始），第 3 次达到阈值直接封顶
    expect(freezeMsFor('transient', 2, p)).toBe(60_000);
    expect(freezeMsFor('transient', 3, p)).toBe(600_000);
    expect(freezeMsFor('transient', 8, p)).toBe(600_000);
  });

  it('不同 Key 用不同策略：A 关闭熔断，B 用 300 秒冻结', () => {
    const b = createCircuitBreaker();
    const policies = new Map([
      ['a', circuitPolicyFromConfig(config({ enabled: false }))],
      ['b', circuitPolicyFromConfig(config({ transientFreezeSeconds: 300 }))],
    ]);
    b.setPolicyResolver((keyPk) => policies.get(keyPk));

    b.recordFailure('a', MODEL, 'transient');
    expect(b.decide('a', MODEL)).toMatchObject({ allow: true, status: 'closed' });
    expect(b.snapshot('a', MODEL).failures).toBe(0);

    b.recordFailure('b', MODEL, 'transient');
    const d = b.decide('b', MODEL);
    expect(d.allow).toBe(false);
    expect(d.retryAfterMs).toBeGreaterThan(290_000);
    expect(b.policyFor('b').freezeDurations.transient).toBe(300_000);
    // 没配的 Key 回退默认策略
    expect(b.policyFor('c').freezeDurations.transient).toBe(FREEZE_DURATIONS.transient);
  });

  it('冻结期间改成禁用：下一次 decide 立即放行并清掉旧状态', () => {
    const b = createCircuitBreaker();
    b.recordFailure(KEY, MODEL, 'transient');
    expect(b.decide(KEY, MODEL).allow).toBe(false);

    b.setPolicyResolver(() => circuitPolicyFromConfig(config({ enabled: false })));
    expect(b.decide(KEY, MODEL)).toMatchObject({ allow: true, status: 'closed' });
    expect(b.snapshot(KEY, MODEL).frozenForMs).toBeNull();
    expect(b.snapshot(KEY, MODEL).failures).toBe(0);
  });

  it('半开恢复阈值按账户策略取值', () => {
    const b = createCircuitBreaker();
    b.setPolicyResolver(() => circuitPolicyFromConfig(config({ successThreshold: 2 })));
    b.recordFailure(KEY, MODEL, 'transient');
    // 快进到半开
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 120_000);
    expect(b.decide(KEY, MODEL).status).toBe('half_open');
    b.recordSuccess(KEY, MODEL);
    expect(b.snapshot(KEY, MODEL).status).toBe('half_open');
    b.recordSuccess(KEY, MODEL);
    expect(b.snapshot(KEY, MODEL).status).toBe('closed');
    vi.useRealTimers();
  });
});
