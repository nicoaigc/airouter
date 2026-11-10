/**
 * 429 不在同一 Key 上重试（D-29 修订的核心）。
 *
 * ── 这一条是 424 秒等待的真正病根 ──
 * 现场：一条 2 MiB 请求撞 `429 tpm exhausted`。我们的重试策略把它当
 * 普通瞬时错误，于是**同一个 Key 重试 3 次、每次最多 30s 超时**：
 *   单候选 = 30s + 0.5s + 30s ≈ 60.5s
 *   7 个候选 × 60.5s = 424s
 * 而结论与第一次就返回完全一样。
 *
 * 为什么对同一 Key 重试必然无效：`tpm exhausted` / `rps exhausted`
 * 是**分钟级窗口**计数，500ms/1s 的指数退避完全落在同一窗口内，
 * 后两次必然继续 429。
 *
 * 为什么不能因此放弃换 Key：限流是 **Key 级独立配额**。逐 Key 直测
 * 同账号 7 个 Key：2 个 OK、5 个 429 —— 换到没被限流的 Key 立刻成功。
 *
 * 所以正确处置是「本 Key 立刻放手，交给上层换下一个」。
 * 只有上游**明确给了 `Retry-After`** 才值得在同一 Key 上等 ——
 * 那说明它知道窗口何时结束。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { deliver } from '@airouter/upstream';

const ENV_KEY = 'AIROUTER_ALLOW_LOOPBACK_UPSTREAM';
const original = process.env[ENV_KEY];
afterEach(() => {
  if (original === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = original;
});

const baseOpts = {
  baseUrl: 'https://api.example.com/v1',
  path: '/v1/chat/completions' as const,
  authStyle: 'bearer' as const,
  secret: 'sk-secret-value-1234',
  body: { model: 'm', messages: [] },
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const RATE_LIMITED_BODY = {
  error: { message: 'tpm exhausted', type: 'quota_exceeded_error', code: '8' },
};

/** 桩：每次都返回 429，记录被调用次数 */
function always429(headers: Record<string, string> = {}) {
  const calls: number[] = [];
  const fn = (async () => {
    calls.push(Date.now());
    return jsonResponse(RATE_LIMITED_BODY, 429, headers);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

describe('A. 429 默认不在同一 Key 上重试', () => {
  it('只调用上游 1 次（旧行为是 3 次 × 30s 超时 = 60s）', async () => {
    const { fn, calls } = always429();
    const r = await deliver({
      ...baseOpts,
      fetchImpl: fn,
      sleepImpl: async () => {},
      // 给足预算，确保"不重试"不是因为预算耗尽
      retryBudgetMs: 120_000,
    });

    /**
     * 核心断言：**只打 1 次**。
     *
     * 旧行为是 3 次。单候选 3 次 × 30s 超时 ≈ 60s，7 个候选就是 424s ——
     * 而这 3 次必然全部 429（限流窗口是分钟级）。
     */
    expect(calls).toHaveLength(1);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.kind).toBe('rate_limited');
      expect(r.statusCode).toBe(429);
      // retried 必须如实为 false：我们确实没重试
      expect(r.retried).toBe(false);
    }
  });

  it('上游给了 Retry-After → 按它等待并重试（不放弃）', async () => {
    /**
     * 反向约束：**不能变成"429 一律不重试"**。
     * `Retry-After` 是上游明确说"X 秒后可以再来"，那是值得等的 ——
     * 它知道窗口何时结束，比我们自己猜准得多。
     */
    const waits: number[] = [];
    let n = 0;
    const fn = (async () => {
      n += 1;
      // 第 1 次 429 带 Retry-After: 2；第 2 次成功
      if (n === 1) return jsonResponse(RATE_LIMITED_BODY, 429, { 'retry-after': '2' });
      return jsonResponse({ ok: 1 });
    }) as unknown as typeof fetch;

    const r = await deliver({
      ...baseOpts,
      fetchImpl: fn,
      sleepImpl: async (ms: number) => { waits.push(ms); },
      retryBudgetMs: 120_000,
    });

    expect(r.ok).toBe(true);
    // 确实等了 Retry-After 指定的 2s（不是自己的 500ms 指数退避）
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBe(2000);
  });

  it('Retry-After 为 HTTP-date 形式时同样遵守', async () => {
    const waits: number[] = [];
    let n = 0;
    const future = new Date(Date.now() + 3000).toUTCString();
    const fn = (async () => {
      n += 1;
      if (n === 1) return jsonResponse(RATE_LIMITED_BODY, 429, { 'retry-after': future });
      return jsonResponse({ ok: 1 });
    }) as unknown as typeof fetch;

    const r = await deliver({
      ...baseOpts,
      fetchImpl: fn,
      sleepImpl: async (ms: number) => { waits.push(ms); },
      retryBudgetMs: 120_000,
    });

    expect(r.ok).toBe(true);
    expect(waits).toHaveLength(1);
    // 约 3s（允许 1s 误差，因为 Date 解析与执行有间隔）
    expect(waits[0]).toBeGreaterThan(1500);
    expect(waits[0]).toBeLessThanOrEqual(3000);
  });
});

describe('B. 5xx / 408 仍然重试（瞬时故障换 Key 也值得试）', () => {
  it('500 会重试，最终把最后一次失败如实返回', async () => {
    let n = 0;
    const fn = (async () => {
      n += 1;
      return jsonResponse({ error: 'boom' }, 500);
    }) as unknown as typeof fetch;

    const r = await deliver({
      ...baseOpts,
      fetchImpl: fn,
      sleepImpl: async () => {},
      retryBudgetMs: 120_000,
    });

    /**
     * 5xx 与 429 不同：上游可能几百毫秒后就恢复，重试是有意义的。
     * 这条防"为了修 429 把重试全关了"的过度修正 ——
     * 那会牺牲对不稳定供应商的容错能力（D-22 的核心诉求）。
     */
    expect(n).toBeGreaterThan(1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.statusCode).toBe(500);
  });

  it('501 这种"永远好不了"的 5xx 也会重试（不额外区分，保持简单）', async () => {
    /**
     * 明确记录取舍：我们没有按 5xx 子码细分。
     * 理由：区分需要维护一张"哪些 5xx 值得重试"的表，而供应商口径不统一，
     * 猜错会让本来能恢复的请求失败。宁可多试两次 —— 代价是秒级。
     */
    let n = 0;
    const fn = (async () => {
      n += 1;
      return jsonResponse({ error: 'not implemented' }, 501);
    }) as unknown as typeof fetch;

    await deliver({ ...baseOpts, fetchImpl: fn, sleepImpl: async () => {}, retryBudgetMs: 120_000 });
    expect(n).toBeGreaterThan(1);
  });
});

describe('C. 408 请求超时仍是瞬时错误', () => {
  it('408 会重试（不是坏请求，是对方没扛住）', async () => {
    let n = 0;
    const fn = (async () => {
      n += 1;
      return jsonResponse({ error: 'timeout' }, 408);
    }) as unknown as typeof fetch;

    await deliver({ ...baseOpts, fetchImpl: fn, sleepImpl: async () => {}, retryBudgetMs: 120_000 });
    expect(n).toBeGreaterThan(1);
  });
});
