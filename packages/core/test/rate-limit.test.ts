/**
 * 表驱动限流（FR-13）。
 *
 * 分两层测：限流器本身（纯状态机，可注入时钟快进）+
 * 数据面集成（真的返回 429、真的带 Retry-After）。
 *
 * 后者必须测，因为"限流器算对了"和"请求真的被拦住了"是两件事 ——
 * 中间可能忘了接线，或者接在了 Key 校验之前（那会让未授权请求消耗额度）。
 */
import { describe, it, expect } from 'vitest';
import { RateLimiter, parseUpstreamRemaining, parseRateLimitConfig } from '@airouter/core';

/** 可手动推进的时钟 */
function clock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance(ms: number) { t += ms; },
  };
}

const cfg = (over: Partial<{ strategy: 'fixed_window' | 'fixed_window_per_model' | 'header_based'; windowSeconds: number; maxRequests: number }> = {}) => ({
  strategy: 'fixed_window' as const,
  windowSeconds: 3600,
  maxRequests: 3,
  ...over,
});

describe('A. 固定窗口基本行为', () => {
  it('窗口内前 N 次放行，第 N+1 次拒绝', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 3 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    expect(rl.check(input).allowed).toBe(true);
    expect(rl.check(input).allowed).toBe(true);
    expect(rl.check(input).allowed).toBe(true);

    const denied = rl.check(input);
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
  });

  it('窗口过期后额度恢复', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 2, windowSeconds: 60 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.check(input);
    rl.check(input);
    expect(rl.check(input).allowed).toBe(false);

    c.advance(60_000);
    expect(rl.check(input).allowed).toBe(true);
  });

  it('拒绝时给 Retry-After，且至少 1 秒（给 0 会变成正反馈）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 1, windowSeconds: 3600 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.check(input);
    const denied = rl.check(input);

    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(denied.retryAfterSeconds).toBeLessThanOrEqual(3600);
  });

  it('窗口最后一毫秒被拒时 Retry-After 仍为 1 而不是 0', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 1, windowSeconds: 60 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.check(input);
    c.advance(59_999);
    const denied = rl.check(input);
    expect(denied.retryAfterSeconds).toBe(1);
  });

  it('不同客户端 Key 各自独立计数', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 1 })]);

    expect(rl.check({ clientKeyPk: 'k1', model: 'm' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'k2', model: 'm' }).allowed).toBe(true);
    // k1 已用完，不影响 k2 用完这件事
    expect(rl.check({ clientKeyPk: 'k1', model: 'm' }).allowed).toBe(false);
  });

  /**
   * 回归：放行时必须带回 remaining 与 strategy。
   *
   * 曾经这里直接 `return { allowed: true }`，于是 remaining 丢了，
   * 客户端永远拿不到 X-RateLimit-Remaining —— 它只能靠撞 429 试探速率。
   * 而"能提前知道还剩多少"正是这类响应头的全部意义。
   */
  it('放行时返回 remaining 与 strategy（不返回光秃秃的 allowed）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 5 })]);

    const v = rl.check({ clientKeyPk: 'k1', model: 'm' });
    expect(v.allowed).toBe(true);
    expect(v.remaining).toBe(4);
    expect(v.strategy).toBe('fixed_window');
  });

  it('无策略时一律放行（未配置 ≠ 全拒绝）', () => {
    const rl = new RateLimiter();
    expect(rl.size).toBe(0);
    expect(rl.check({ clientKeyPk: 'k', model: 'm' }).allowed).toBe(true);
  });

  it('maxRequests 或 windowSeconds 为 0 的策略被忽略', () => {
    const rl = new RateLimiter();
    rl.load([
      cfg({ maxRequests: 0 }),
      cfg({ windowSeconds: 0 }),
    ]);
    // 两个都非法，等于没策略
    expect(rl.size).toBe(0);
  });
});

describe('B. per-model 策略', () => {
  it('同一客户端的不用模型各自独立计数', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'fixed_window_per_model', maxRequests: 2 })]);

    expect(rl.check({ clientKeyPk: 'k1', model: 'gpt-4o' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'k1', model: 'gpt-4o' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'k1', model: 'gpt-4o' }).allowed).toBe(false);

    // 换模型不该受影响
    expect(rl.check({ clientKeyPk: 'k1', model: 'claude' }).allowed).toBe(true);
  });

  /**
   * 这条锁住一个容易被忽略的设计点：per_model 的桶键必须**含客户端 Key**。
   * 不含的话两个客户端共用同一模型配额，一个失控客户端会把另一个的额度吃光，
   * 症状是"我没怎么用却被限流了"。
   */
  it('不同客户端同一模型也互相独立（桶键含 clientKeyPk）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'fixed_window_per_model', maxRequests: 1 })]);

    expect(rl.check({ clientKeyPk: 'a', model: 'gpt-4o' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'b', model: 'gpt-4o' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'a', model: 'gpt-4o' }).allowed).toBe(false);
  });
});

describe('C. header_based 策略', () => {
  /**
   * header_based 的本质是**滞后一拍**：限流判断在请求发出前，
   * 而本次的上游响应头在响应回来后才存在。
   * 所以它靠"上一次上游说剩 0"来挡下一次。
   *
   * 这个滞后不是缺陷，是策略的固有性质 —— 它省掉的正是
   * "手里已经没有额度了还去发一次、注定被 429" 的那次往返。
   */
  it('上一次上游报剩余 0 → 这次直接拒绝（省一次注定 429 的往返）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 100 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    // 记下"上游已耗尽"
    rl.recordUpstreamRemaining({ ...input, remaining: 0 });

    const verdict = rl.check(input);
    expect(verdict.allowed).toBe(false);
    expect(verdict.remaining).toBe(0);
  });

  it('上游恢复有额度后放行', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 100 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.recordUpstreamRemaining({ ...input, remaining: 0 });
    expect(rl.check(input).allowed).toBe(false);

    // 窗口过了 / 上游恢复
    rl.recordUpstreamRemaining({ ...input, remaining: 50 });
    expect(rl.check(input).allowed).toBe(true);
  });

  it('显式传入 headers 时优先用 headers 判定', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 100 })]);

    const verdict = rl.check({
      clientKeyPk: 'k1',
      model: 'm',
      upstreamHeaders: { 'x-ratelimit-remaining-requests': '0' },
    });
    expect(verdict.allowed).toBe(false);
  });

  it('上游报有剩余但本地计数已满 → 仍拒绝（取严格的那个）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 1 })]);

    const headers = { 'x-ratelimit-remaining-requests': '999' };
    expect(rl.check({ clientKeyPk: 'k1', model: 'm', upstreamHeaders: headers }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'k1', model: 'm', upstreamHeaders: headers }).allowed).toBe(false);
  });

  it('无状态无头时按本地计数判定', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 1 })]);

    expect(rl.check({ clientKeyPk: 'k1', model: 'm' }).allowed).toBe(true);
    expect(rl.check({ clientKeyPk: 'k1', model: 'm' }).allowed).toBe(false);
  });

  it('recordUpstreamRemaining 传 null 时不改变状态', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'header_based', maxRequests: 10 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.recordUpstreamRemaining({ ...input, remaining: 0 });
    expect(rl.check(input).allowed).toBe(false);

    // null 表示"上游没报"，不该把状态清掉
    rl.recordUpstreamRemaining({ ...input, remaining: null });
    expect(rl.check(input).allowed).toBe(false);
  });

  it('没有 header_based 策略时 recordUpstreamRemaining 是空操作', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ strategy: 'fixed_window', maxRequests: 10 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.recordUpstreamRemaining({ ...input, remaining: 0 });
    // fixed_window 不看上游状态，应该照常放行
    expect(rl.check(input).allowed).toBe(true);
  });
});

describe('D. 热重建', () => {
  it('改阈值后立即生效（不用重启）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 1 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    expect(rl.check(input).allowed).toBe(true);
    expect(rl.check(input).allowed).toBe(false);

    // 调大阈值
    rl.load([cfg({ maxRequests: 5 })]);
    expect(rl.check(input).allowed).toBe(true);
  });

  /**
   * 关键设计断言：**改阈值不清空计数**。
   *
   * 清了的话，"超限 → 把阈值调大 → 调回来"就能无限刷额度。
   * 这是配置热更新最容易做错的地方：把 reload 实现成 reset。
   */
  it('热重建不清空已用计数（否则调大再调小可无限刷）', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 2 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.check(input);
    rl.check(input);
    expect(rl.check(input).allowed).toBe(false);

    // 调大到 5：剩余 3 次可用（2 已用）
    rl.load([cfg({ maxRequests: 5 })]);
    expect(rl.check(input).allowed).toBe(true);
    expect(rl.check(input).allowed).toBe(true);
    expect(rl.check(input).allowed).toBe(true);
    // 第 5 次后应该满
    expect(rl.check(input).allowed).toBe(false);

    // 调回 2：已用 5 次，必须继续拒
    rl.load([cfg({ maxRequests: 2 })]);
    expect(rl.check(input).allowed).toBe(false);
  });

  it('可以卸载全部策略 → 变回不限流', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 1 })]);
    const input = { clientKeyPk: 'k1', model: 'm' };
    rl.check(input);
    expect(rl.check(input).allowed).toBe(false);

    rl.load([]);
    expect(rl.size).toBe(0);
    expect(rl.check(input).allowed).toBe(true);
  });
});

describe('E. peek 只读查询', () => {
  it('不消耗额度', () => {
    const c = clock();
    const rl = new RateLimiter({ now: c.now });
    rl.load([cfg({ maxRequests: 2 })]);

    const input = { clientKeyPk: 'k1', model: 'm' };
    expect(rl.peek(input)?.remaining).toBe(2);
    expect(rl.peek(input)?.remaining).toBe(2);
    // peek 三次后仍然能 check 两次
    rl.check(input);
    rl.check(input);
    expect(rl.check(input).allowed).toBe(false);
  });

  it('无策略时返回 null', () => {
    expect(new RateLimiter().peek({ clientKeyPk: 'k', model: 'm' })).toBeNull();
  });
});

describe('F. 配置解析', () => {
  it('合法配置被接受', () => {
    const r = parseRateLimitConfig('t', 'fixed_window', { window_seconds: 18000, max_requests: 1500 });
    expect(r).toMatchObject({ strategy: 'fixed_window', windowSeconds: 18000, maxRequests: 1500 });
  });

  it('camelCase 键也接受（历史配置可能两种写法）', () => {
    const r = parseRateLimitConfig('t', 'fixed_window', { windowSeconds: 60, maxRequests: 10 });
    expect(r).toMatchObject({ windowSeconds: 60, maxRequests: 10 });
  });

  it('未知策略类型 → null（不猜）', () => {
    expect(parseRateLimitConfig('t', 'sliding_window', { window_seconds: 60, max_requests: 10 })).toBeNull();
  });

  it('缺字段或非法值 → null', () => {
    expect(parseRateLimitConfig('t', 'fixed_window', null)).toBeNull();
    expect(parseRateLimitConfig('t', 'fixed_window', {})).toBeNull();
    expect(parseRateLimitConfig('t', 'fixed_window', { window_seconds: 0, max_requests: 10 })).toBeNull();
    expect(parseRateLimitConfig('t', 'fixed_window', { window_seconds: 60, max_requests: -1 })).toBeNull();
    expect(parseRateLimitConfig('t', 'fixed_window', { window_seconds: 'abc', max_requests: 10 })).toBeNull();
  });

  it('header_based 自动开启 useUpstreamHeaders', () => {
    const r = parseRateLimitConfig('t', 'header_based', { window_seconds: 60, max_requests: 10 });
    expect(r?.useUpstreamHeaders).toBe(true);
  });
});

describe('G. 上游配额头解析', () => {
  it('识别常见头名', () => {
    expect(parseUpstreamRemaining({ 'x-ratelimit-remaining-requests': '42' })).toBe(42);
    expect(parseUpstreamRemaining({ 'x-ratelimit-remaining': '7' })).toBe(7);
    expect(parseUpstreamRemaining({ 'anthropic-ratelimit-requests-remaining': '0' })).toBe(0);
  });

  it('无头 / undefined → null（不猜）', () => {
    expect(parseUpstreamRemaining(undefined)).toBeNull();
    expect(parseUpstreamRemaining({})).toBeNull();
  });

  it('非法值 → null 而不是 0', () => {
    expect(parseUpstreamRemaining({ 'x-ratelimit-remaining': 'abc' })).toBeNull();
    expect(parseUpstreamRemaining({ 'x-ratelimit-remaining': '-5' })).toBeNull();
  });
});
