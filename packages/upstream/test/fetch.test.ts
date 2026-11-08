/**
 * 上游投递行为（C4 健壮性：超时 / 重试 / 限长 / 不跟随重定向）。
 *
 * 全部用注入的 fetch 桩，不碰真实网络。
 * 这些行为如果只靠真实上游验证，等于永远不测 —— 没人会为了测超时
 * 去搭一个真的会挂起的服务。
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

describe('A. 认证头与请求形态', () => {
  it('bearer 风格写 Authorization', async () => {
    let seen: Headers | null = null;
    await deliver({
      ...baseOpts,
      fetchImpl: (async (_u: string, init: RequestInit) => {
        seen = new Headers(init.headers as Record<string, string>);
        return jsonResponse({ ok: 1 });
      }) as unknown as typeof fetch,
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
        return jsonResponse({ error: 'rate limited' }, 429, { 'retry-after': '20' });
      }) as unknown as typeof fetch,
    });
    expect(n).toBe(2);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.kind).toBe('rate_limited');
      // FR-16 要求原样透传给客户端
      expect(res.retryAfter).toBe('20');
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
    });
    expect(n).toBe(2); // MAX_ATTEMPTS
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
