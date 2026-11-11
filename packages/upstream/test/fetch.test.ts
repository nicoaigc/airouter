/**
 * 上游投递行为（C4 健壮性：超时 / 重试 / 限长 / 不跟随重定向）。
 *
 * 全部用注入的 fetch 桩，不碰真实网络。
 * 这些行为如果只靠真实上游验证，等于永远不测 —— 没人会为了测超时
 * 去搭一个真的会挂起的服务。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { deliver, parseRetryAfterMs } from '@airouter/upstream';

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

describe('A. 认证头与请求形态', () => {
  it('bearer 风格写 Authorization', async () => {
    let seen: Headers | null = null;
    await deliver({
      ...baseOpts,
      fetchImpl: (async (_u: string, init: RequestInit) => {
        seen = new Headers(init.headers as Record<string, string>);
        return jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(seen!.get('authorization')).toBe('Bearer sk-secret-value-1234');
    expect(seen!.get('x-api-key')).toBeNull();
  });

  it('x-api-key 风格写 x-api-key', async () => {
    let seen: Headers | null = null;
    await deliver({
      ...baseOpts,
      authStyle: 'x-api-key',
      fetchImpl: (async (_u: string, init: RequestInit) => {
        seen = new Headers(init.headers as Record<string, string>);
        return jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(seen!.get('x-api-key')).toBe('sk-secret-value-1234');
    expect(seen!.get('authorization')).toBeNull();
  });

  it('redirect: manual —— 绝不跟随重定向（3xx 到内网是 SSRF 经典绕过）', async () => {
    let redirectMode: RequestRedirect | undefined;
    await deliver({
      ...baseOpts,
      fetchImpl: (async (_u: string, init: RequestInit) => {
        redirectMode = init.redirect;
        return jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(redirectMode).toBe('manual');
  });
});

describe('B. 超时', () => {
  it('超时 → kind=timeout，且带固定文案（不含内部拓扑）', async () => {
    const res = await deliver({
      ...baseOpts,
      timeoutMs: 30,
      fetchImpl: (async () => {
        const e = new Error('The operation was aborted');
        e.name = 'TimeoutError';
        throw e;
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('timeout');
      expect(res.message).toContain('timeout');
      expect(res.message).not.toContain('api.example.com');
    }
  });

  it('超时会传入 AbortSignal（否则上游挂起会耗尽连接）', async () => {
    let hasSignal = false;
    await deliver({
      ...baseOpts,
      fetchImpl: (async (_u: string, init: RequestInit) => {
        hasSignal = init.signal instanceof AbortSignal;
        return jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(hasSignal).toBe(true);
  });
});

describe('C. 重试策略', () => {
  it('5xx 可重试：503 → 第二次成功', async () => {
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return n === 1 ? jsonResponse({ e: 1 }, 503) : jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(2);
    expect(res.ok).toBe(true);
  });

  it('4xx 不重试：401 只请求一次（重试只会烧配额，且让客户端多等）', async () => {
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ error: 'unauthorized' }, 401);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(1);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('http_4xx');
  });

  it('429 可重试，且透传 Retry-After', async () => {
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '0' });
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    // MAX_ATTEMPTS = 3：首次 + 2 次重试
    expect(n).toBe(3);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('rate_limited');
      // FR-16 要求原样透传给客户端
      expect(res.retryAfter).toBe('0');
    }
  });

  it('重试次数有上限（不会无限重试）', async () => {
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({}, 500);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(3); // MAX_ATTEMPTS
  });
});

describe('D. 响应体限长', () => {
  it('超过 maxResponseBytes → kind=too_large，且立刻中断不读完', async () => {
    const big = 'x'.repeat(5000);
    const res = await deliver({
      ...baseOpts,
      maxResponseBytes: 1000,
      fetchImpl: (async () => new Response(JSON.stringify({ big }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('too_large');
  });

  it('正常大小可通过', async () => {
    const res = await deliver({
      ...baseOpts,
      maxResponseBytes: 10_000,
      fetchImpl: (async () => jsonResponse({ ok: 'small' })) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
  });
});

describe('E. 异常与边界响应', () => {
  it('3xx 不跟随，报为失败并说明原因', async () => {
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => new Response('', { status: 302, headers: { location: 'http://169.254.169.254/' } })) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('redirect');
      // 不能把 location 目标带出去
      expect(res.message).not.toContain('169.254');
    }
  });

  it('非 JSON 响应 → 失败（不把 HTML 错误页当成功）', async () => {
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => new Response('<html>oops</html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('non-JSON');
  });

  it('base_url 是内网 → 直接拒绝，不发请求', async () => {
    let called = false;
    const res = await deliver({
      ...baseOpts,
      baseUrl: 'http://169.254.169.254/latest',
      fetchImpl: (async () => {
        called = true;
        return jsonResponse({});
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(called).toBe(false);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('bad_url');
  });

  it('只收集与限流相关的响应头，不把 Set-Cookie 之类带出去', async () => {
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => jsonResponse({ ok: 1 }, 200, {
        'x-ratelimit-remaining-requests': '42',
        'set-cookie': 'session=should-not-leak',
      })) as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.headers['x-ratelimit-remaining-requests']).toBe('42');
      expect(JSON.stringify(res.headers)).not.toContain('should-not-leak');
    }
  });
});

/**
 * 不稳定供应商的重试语义（需求方明确指出的真实场景）。
 *
 * 背景：部分供应商（聚合型/中转型）**同一次请求常要打两三次才成功**。
 * 原项目（AIProvider）整套复杂度里很大一部分就是在处理这个，
 * 而不是协议转换。这组测试锁住四条最容易被改坏的行为：
 *
 *   1. 前两次失败、第三次成功 → 必须返回成功（这是核心诉求）
 *   2. 429 的等待时长必须听上游 Retry-After，而不是固定节奏硬撞
 *   3. 重试预算到了必须停手（怕慢），不能把请求挂住
 *   4. 不可重试的 4xx 必须立刻返回，不浪费次数
 */
describe('E. 不稳定供应商的重试语义', () => {
  it('前两次 503、第三次成功 → 最终成功（"多打几次才行"的核心诉求）', async () => {
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        if (n < 3) return jsonResponse({ error: 'temporarily unavailable' }, 503);
        return jsonResponse({ choices: [{ message: { content: 'ok' } }] }, 200);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(3);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.status).toBe(200);
      // 内部重试对调用方透明，但日志层需要知道"这条是重试后成功的"
      expect(res.latencyMs).toBeGreaterThanOrEqual(0);
    }
  });

  it('首次成功时不重试（不能为了"保险"白打两次）', async () => {
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ choices: [] }, 200);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(1);
    expect(res.ok).toBe(true);
  });

  it('429 且 Retry-After: 0 时快速重试并成功（听上游节奏）', async () => {
    let n = 0;
    const t0 = Date.now();
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        if (n === 1) return jsonResponse({ error: 'slow down' }, 429, { 'retry-after': '0' });
        return jsonResponse({ choices: [] }, 200);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(2);
    expect(res.ok).toBe(true);
    // Retry-After: 0 应当几乎不等待（远小于默认退避 500ms）
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('Retry-After 超过预算时立刻放弃，不真的等到天荒地老', async () => {
    let n = 0;
    const t0 = Date.now();
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        // 上游要求等 20 秒，但预算只有 1 秒
        return jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '20' });
      }) as unknown as typeof fetch,
      retryBudgetMs: 1_000,
    });
    expect(n).toBe(1); // 一次都没重试
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('rate_limited');
      expect(res.message).toContain('retry budget exhausted');
    }
    // 关键：没有真的等 20 秒
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('401 不重试（重试无收益，只会多烧一次配额）', async () => {
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ error: 'unauthorized' }, 401);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(1);
  });

  it('400 不重试（请求本身有问题，重发也没用）', async () => {
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ error: 'bad request' }, 400);
      }) as unknown as typeof fetch,
      sleepImpl: async () => {},
    });
    expect(n).toBe(1);
  });

  it('502 / 504 也重试（网关型上游的典型抖动）', async () => {
    for (const status of [502, 504]) {
      let n = 0;
      const res = await deliver({
        ...baseOpts,
        fetchImpl: (async () => {
          n += 1;
          if (n < 3) return jsonResponse({}, status);
          return jsonResponse({ choices: [] }, 200);
        }) as unknown as typeof fetch,
      });
      expect(n).toBe(3);
      expect(res.ok).toBe(true);
    }
  });
});

describe('F. parseRetryAfterMs 解析', () => {
  it('delta-seconds 形式', () => {
    expect(parseRetryAfterMs('5')).toBe(5_000);
    expect(parseRetryAfterMs('0')).toBe(0);
    expect(parseRetryAfterMs(' 3 ')).toBe(3_000);
  });

  it('HTTP-date 形式（过去的时间按 0 处理）', () => {
    const past = new Date(Date.now() - 60_000).toUTCString();
    expect(parseRetryAfterMs(past)).toBe(0);
  });

  it('HTTP-date 形式（未来时间换算成毫秒）', () => {
    const future = new Date(Date.now() + 10_000).toUTCString();
    const ms = parseRetryAfterMs(future);
    expect(ms).not.toBeNull();
    // 允许几秒误差（解析/执行耗时）
    expect(ms!).toBeGreaterThan(5_000);
    expect(ms!).toBeLessThanOrEqual(10_000);
  });

  it('缺失或无法解析返回 null（由调用方退回指数退避）', () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
    expect(parseRetryAfterMs('')).toBeNull();
    expect(parseRetryAfterMs('not-a-date')).toBeNull();
  });

  it('超大值被夹到上限（防止上游让我们等一小时）', () => {
    expect(parseRetryAfterMs('999999')).toBe(30_000);
  });
});

describe('G. 退避时长可被精确断言（不靠测量实际耗时）', () => {
  it('429 带 Retry-After: 3 → 实际等待 3000ms（听上游，而不是固定 500ms）', async () => {
    const delays: number[] = [];
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '3' });
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => { delays.push(ms); },
      retryBudgetMs: 60_000,
    });
    // 3 次尝试 → 2 次退避，都应严格遵守 3s
    expect(n).toBe(3);
    expect(delays).toEqual([3_000, 3_000]);
  });

  it('5xx 无 Retry-After → 指数退避 500ms → 1000ms（含 ±25% 抖动）', async () => {
    const delays: number[] = [];
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({}, 500);
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => { delays.push(ms); },
      retryBudgetMs: 60_000,
    });
    expect(n).toBe(3);
    expect(delays).toHaveLength(2);
    // 第一档 500ms ± 25% → [375, 625]
    expect(delays[0]).toBeGreaterThanOrEqual(375);
    expect(delays[0]).toBeLessThanOrEqual(625);
    // 第二档 1000ms ± 25% → [750, 1250]
    expect(delays[1]).toBeGreaterThanOrEqual(750);
    expect(delays[1]).toBeLessThanOrEqual(1250);
  });

  it('预算够一次重试时只重试一次就停', async () => {
    const delays: number[] = [];
    let n = 0;
    const res = await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        return jsonResponse({}, 500);
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => { delays.push(ms); },
      /**
       * ── 预算取 700 而不是 800（这条用例原先约 7% 概率假红）──
       *
       * 退避是 `500ms ±25%` → 第一次落在 [375, 625]，第二次落在 [750, 1250]。
       * 而 `spent` 由 `Date.now()` 计算，本用例的 `sleepImpl` 是假的、**不推进时间**，
       * 所以 `spent` 恒为 ~0 —— 预算检查于是退化成"这一档延时的抖动值是否 ≤ 预算"。
       *
       * 取 800 时：第一次 [375,625] 总能过；第二次 [750,1250] 却**正好横跨 800**，
       * 抖动落在 750~800 那一小段时会多睡一次，`n` 变成 3 —— 约 7% 概率假红
       * （已在干净仓库上独立复现 30 次挂 2 次）。这不是预算语义有问题，
       * 是断言依赖了一个恰好横跨阈值的随机区间。
       *
       * 取 700 后两档区间与阈值不再相交：第一次恒过、第二次恒不过。
       * 语义不变（"预算只够一次退避"），断言变确定。
       */
      retryBudgetMs: 700,
    });
    expect(n).toBe(2);
    expect(delays).toHaveLength(1);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('retry budget exhausted');
  });
});

/**
 * 503 + Retry-After 也必须遵守（受控实测发现的缺口）。
 *
 * 最初只对 429 读 Retry-After，实测立刻暴露：mock 上游返回
 * `503 + Retry-After: 1`（网关型供应商的过载保护常用 503 而非 429），
 * 退避仍是 514ms 指数退避，无视了它要求的 1s ——
 * 等于「在它明确说别来的时刻继续敲门」。
 */
describe('H. 任何可重试状态码都遵守 Retry-After', () => {
  it('503 + Retry-After: 2 → 退避 2000ms（不退回指数退避）', async () => {
    const delays: number[] = [];
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        if (n === 1) {
          return jsonResponse({ error: 'overloaded' }, 503, { 'retry-after': '2' });
        }
        return jsonResponse({ choices: [] }, 200);
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => { delays.push(ms); },
      retryBudgetMs: 60_000,
    });
    expect(n).toBe(2);
    expect(delays).toEqual([2_000]);
  });

  it('503 无 Retry-After → 退回指数退避（不被无头响应卡住）', async () => {
    const delays: number[] = [];
    let n = 0;
    await deliver({
      ...baseOpts,
      fetchImpl: (async () => {
        n += 1;
        if (n === 1) return jsonResponse({}, 503);
        return jsonResponse({ choices: [] }, 200);
      }) as unknown as typeof fetch,
      sleepImpl: async (ms) => { delays.push(ms); },
      retryBudgetMs: 60_000,
    });
    expect(delays).toHaveLength(1);
    // 500ms ± 25%
    expect(delays[0]).toBeGreaterThanOrEqual(375);
    expect(delays[0]).toBeLessThanOrEqual(625);
  });
});
