/**
 * 上游流式打开与首 chunk 探测（D-53）。
 *
 * ── 这一组锁的是"20 秒必挂"那个缺陷 ──
 * 用户报「经常还没思考结束，就 502 了」。根因是首 chunk 超时用了
 * `AbortSignal.timeout(ms)`：它从**创建那一刻**起倒计时，到点无条件
 * abort 整个请求 —— **包括已经在读的响应体**。
 *
 * 于是只要一条流活过 20 秒，它必然在 20 秒整被我们自己砍断，
 * 与上游是否健康毫无关系。推理型模型的思考阶段常不吐可见内容，
 * 熬过 20 秒是常态 → 这类模型几乎必挂，而且报的是 502（响应已提交，
 * 无法再换候选）。
 *
 * 修法是用 `AbortController` + 手动 `setTimeout`，首 chunk 到手就
 * `clearTimeout`。下面两条用例分别锁"该停的时候停了"与"该切的时候切了"。
 *
 * ── 时间尺度为什么压到毫秒 ──
 * 这类用例最容易写成"真跑 20 秒"，那会让整个套件慢到没人愿意跑，
 * 最后被 `testTimeout` 赶着改成断言更少的东西。用 300ms 这个尺度，
 * 缺陷照样暴露（旧实现 300ms 必断），而用例本身不到 1 秒。
 */
import { describe, it, expect } from 'vitest';
import { openStream } from '../src/stream';

const enc = new TextEncoder();

/**
 * 造一个可控的上游 fetch。
 *
 * ── 为什么要尊重 `init.signal` ──
 * 注入的 fetch 如果不响应 abort，测"超时是否生效"就永远是假绿 ——
 * 真实 fetch 会响应，桩也必须响应，否则被测代码的 abort 路径
 * 在测试里根本没有被走到。
 */
function upstream(opts: {
  /** 首帧延迟（ms）；0 表示立即 */
  firstAfterMs?: number;
  /** 首帧之后每隔多久吐一帧 */
  intervalMs?: number;
  /** 总共吐多少帧（含首帧） */
  total?: number;
  /** 直接返回这个状态码（早退分支用） */
  status?: number;
}): { fetchImpl: typeof fetch; aborted: () => boolean } {
  let aborted = false;

  const fetchImpl = ((_url: string, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    const timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = [];
    const cleanup = (): void => {
      for (const t of timers) { clearTimeout(t); clearInterval(t); }
    };

    /** 早退分支：立刻给出状态码 */
    if (opts.status && opts.status >= 400) {
      resolve(new Response('boom', { status: opts.status }));
      return;
    }

    let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
      cancel() { aborted = true; cleanup(); },
    });

    if (signal) {
      signal.addEventListener('abort', () => {
        aborted = true;
        cleanup();
        /**
         * 模拟真实 fetch 被 abort 时的**两种**后果，缺一不可：
         *
         * ① promise 未 resolve 时 reject —— 覆盖"连响应头都没到"。
         * ② body 流 error —— 覆盖"响应头到了、正在等首帧"。
         *
         * ② 才是本用例真正要走的路：`openStream` 已经拿到 Response，
         * 正在 `await gen.next()` 读第一个 data 行，此时 abort 必须让
         * 那个 await 抛错，才能被归类成 `timeout` 而不是冒到上层去。
         */
        try {
          controller?.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        } catch { /* 流已关闭 */ }
        reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
      }, { once: true });
    }

    resolve(new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));

    const total = opts.total ?? 1;
    const interval = opts.intervalMs ?? 50;
    let sent = 0;

    const emitOne = (): void => {
      if (aborted || !controller) return;
      const payload = sent === 0
        ? 'data: {"first":true}\n\n'
        : `data: {"n":${sent}}\n\n`;
      controller.enqueue(enc.encode(payload));
      sent++;
      if (sent >= total) {
        controller.close();
        cleanup();
      }
    };

    /** 首帧 */
    if (opts.firstAfterMs && opts.firstAfterMs > 0) {
      timers.push(setTimeout(() => {
        emitOne();
        /** 首帧之后启程，把剩余的按 interval 吐完 */
        if (total > 1) {
          timers.push(setInterval(emitOne, interval));
        }
      }, opts.firstAfterMs));
    } else {
      emitOne();
      if (total > 1) {
        timers.push(setInterval(emitOne, interval));
      }
    }
  })) as unknown as typeof fetch;

  return { fetchImpl, aborted: () => aborted };
}

const base = {
  baseUrl: 'https://upstream.example.com',
  path: '/v1/chat/completions' as const,
  authStyle: 'bearer' as const,
  secret: 'sk-test',
  body: {},
};

describe('A. 首 chunk 超时只管到首 chunk 为止', () => {
  /**
   * ── D-53 的核心回归 ──
   *
   * 超时设 300ms，上游要吐 6 帧 × 150ms ≈ 900ms。
   * 旧行为（计时器不停）：流在 300ms 处被切断，`rest.next()` 抛 TimeoutError。
   * 修好后：完整读完 6 帧。
   */
  it('首 chunk 到手后计时器停掉：短超时不会切断长流', async () => {
    const up = upstream({ intervalMs: 150, total: 6 });
    const r = await openStream({
      ...base,
      firstChunkTimeoutMs: 300,
      fetchImpl: up.fetchImpl,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    expect(r.firstChunk).toContain('first');

    let count = 1;
    for (;;) {
      const next = await r.rest.next();
      if (next.done) break;
      count++;
    }
    /** 6 帧全部到达，没有在第 300ms 被砍 */
    expect(count).toBe(6);
  }, 10_000);

  it('首 chunk 迟迟不到时仍然按时超时（该切的还是要切）', async () => {
    /**
     * 反方向：不能因为"停计时器"就把超时整个废掉。
     * 上游 5 秒不吐第一个字，超时 200ms → 必须判 `timeout`，
     * 让调用方去换下一个候选。
     */
    const up = upstream({ firstAfterMs: 5_000, total: 2 });
    const t0 = Date.now();
    const r = await openStream({
      ...base,
      firstChunkTimeoutMs: 200,
      fetchImpl: up.fetchImpl,
    });
    const elapsed = Date.now() - t0;

    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('timeout');
    expect(elapsed).toBeLessThan(2_000);
    /** 流被真正取消，而不是留在后台空转 */
    expect(up.aborted()).toBe(true);
  }, 10_000);
});

describe('B. 早退分支', () => {
  it('上游 500 时立即返回 http_5xx，不等超时', async () => {
    const up = upstream({ status: 500 });
    const t0 = Date.now();
    const r = await openStream({ ...base, firstChunkTimeoutMs: 5_000, fetchImpl: up.fetchImpl });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('http_5xx');
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('200 但没有任何 data 行 → empty_stream（可换候选）', async () => {
    const fetchImpl = (async () => new Response(
      new ReadableStream({ start(c) { c.close(); } }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch;

    const r = await openStream({ ...base, firstChunkTimeoutMs: 1_000, fetchImpl });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.kind).toBe('empty_stream');
  });
});

describe('C. 首 chunk 探测按原文返回', () => {
  it('首 chunk 去掉 `data: ` 前缀且是合法 JSON', async () => {
    const fetchImpl = (async () => new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"x":2}\n\n'));
          c.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )) as unknown as typeof fetch;

    const r = await openStream({ ...base, firstChunkTimeoutMs: 1_000, fetchImpl });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.firstChunk.startsWith('data:')).toBe(false);
    expect(() => JSON.parse(r.firstChunk)).not.toThrow();
  });
});
