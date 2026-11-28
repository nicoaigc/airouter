/**
 * 上游流式投递与首 chunk 探测（FR-07 / FR-09 / FR-16）。
 *
 * 与 fetch.ts 的非流式版本分开，因为两者的失败语义不同：
 *  - 非流式：拿到完整响应体才算成功，失败可以重试
 *  - 流式：**拿到第一个 chunk 就算成功**，此后失败无法回退
 *
 * 首 chunk 探测是这个文件存在的理由。它把"是否成功"的判断点
 * 从"响应头到达"推到"第一个数据到达"，从而避免：
 *   上游回了 200 + 空流 → 客户端收到 200 → 一直等到超时 → 用户以为是网络问题
 * 这类问题在旧系统里被记作 RK-11，且无法在响应开始后补救。
 */
import { checkUpstreamUrl, buildUpstreamUrl } from './ssrf';
import type { UpstreamPath } from './fetch';
import { prepareSecureDispatcher } from './dns-guard';

export interface StreamOpenOptions {
  baseUrl: string;
  path: UpstreamPath;
  authStyle: 'bearer' | 'x-api-key';
  secret: string;
  body: Record<string, unknown>;
  /** 连接与首 chunk 的总超时。超过则视为失败，可 fallback。 */
  firstChunkTimeoutMs?: number;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

export type StreamFailKind =
  | 'timeout'
  | 'network'
  | 'http_4xx'
  | 'http_5xx'
  | 'rate_limited'
  | 'empty_stream'
  | 'bad_url';

export interface StreamOpenSuccess {
  ok: true;
  /** 首 chunk 的原始 data 字符串（已去掉 `data: ` 前缀），非空的 */
  firstChunk: string;
  /** 继续消费剩余事件。调用方从首 chunk 之后开始读。 */
  rest: AsyncGenerator<string, void, unknown>;
  status: number;
  headers: Record<string, string>;
}

export interface StreamOpenFailure {
  ok: false;
  kind: StreamFailKind;
  statusCode?: number;
  retryAfter?: string;
  message: string;
  latencyMs: number;
}

export type StreamOpenResult = StreamOpenSuccess | StreamOpenFailure;

/**
 * 默认首 chunk 超时 5 分钟。
 *
 * 2026-11-24 调整，理由：单候选别名（ai/glm-5.3-flash 仅 1 个绑定）没有冗余，
 * 阈值过紧会把唯一通路冻死。历史成功请求首块 p99 为 13.5 秒、最大 79 秒，
 * 5 分钟能完全覆盖慢上游抖动，避免误杀。
 *
 * 代价：上游真挂时，单候选要等满 5 分钟才判失败并返回 503。
 * 根治仍是增加绑定冗余，而不是继续放大阈值。
 */
const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 300_000;

/** 逐行解析 SSE，产出 data 字段的值 */
async function* parseStream(
  body: ReadableStream<Uint8Array> | null
): AsyncGenerator<string, void, unknown> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (line.startsWith('data:')) {
            const data = line.slice(5).trimStart();
            if (data) yield data;
          }
        }
      }
    }
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        if (line.startsWith('data:')) {
          const data = line.slice(5).trimStart();
          if (data) yield data;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * 打开流并等首 chunk。
 *
 * 返回时若 ok，则首 chunk 已经在手上，调用方可以安全地 `writer.start()`。
 * 若 !ok，说明没有任何字节被承诺给客户端，可以正常返回错误并 fallback。
 */
export async function openStream(opts: StreamOpenOptions): Promise<StreamOpenResult> {
  const started = Date.now();
  const check = checkUpstreamUrl(opts.baseUrl);
  if (!check.ok) {
    return {
      ok: false,
      kind: 'bad_url',
      message: `upstream url rejected: ${check.reason}`,
      latencyMs: 0,
    };
  }

  const url = buildUpstreamUrl(opts.baseUrl, opts.path);
  const timeoutMs = opts.firstChunkTimeoutMs ?? DEFAULT_FIRST_CHUNK_TIMEOUT_MS;
  const doFetch = opts.fetchImpl ?? fetch;

  /**
   * NFR-13 第二重，与 fetch.ts 里的 deliver 同源。
   * 流式路径**尤其**不能漏：它建的是长连接，一旦连到内网，
   * 攻击者能持续读取响应体（非流式至少还有体积上限兜着）。
   */
  let dispatcher: Awaited<ReturnType<typeof prepareSecureDispatcher>> | null = null;
  if (opts.fetchImpl === undefined) {
    const prepared = await prepareSecureDispatcher(opts.baseUrl, { timeoutMs });
    if (!prepared.ok) {
      return {
        ok: false,
        kind: 'bad_url',
        message: `upstream dns check rejected: ${prepared.result.reason}${prepared.result.detail ? ` (${prepared.result.detail})` : ''}`,
        latencyMs: Date.now() - started,
      };
    }
    dispatcher = prepared;
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...opts.extraHeaders,
  };
  if (opts.authStyle === 'bearer') headers.authorization = `Bearer ${opts.secret}`;
  else headers['x-api-key'] = opts.secret;

  /**
   * ── 首 chunk 超时必须自己管，不能用 `AbortSignal.timeout`（D-53）──
   *
   * `AbortSignal.timeout(ms)` 从**创建那一刻**起倒计时，到点无条件 abort
   * 整个请求 —— **包括已经在读的响应体**。用它当"首 chunk 超时"是错的：
   *
   *     模型思考 25s → 第 20 秒时我们自己的信号切断了流 → 客户端看到 502
   *
   * 实测（1200ms 信号 + 每 300ms 吐一帧的上游）：327/632/941ms 都正常收到，
   * 1206ms 准时抛 `TimeoutError`。也就是说，只要一条流活过 20 秒，
   * 它必然在 20 秒整被砍 —— 与上游是否健康、是否正在输出毫无关系。
   *
   * 用户的描述正是这个现象：「经常还没思考结束，就 502 了」。推理型模型
   * 的思考阶段往往不吐可见内容（或只吐稀疏的 `reasoning_content`），
   * 熬过 20 秒是常态，于是这类模型几乎必挂。
   *
   * ── 正确做法 ──
   * `AbortController` + 手动 `setTimeout`，**首 chunk 到手就 `clearTimeout`**。
   * 计时器只覆盖"连接 + 响应头 + 第一个 data 行"，正是这个选项名的含义。
   *
   * 与非流式那条路径（`fetch.ts` 里 `AbortSignal.timeout` 覆盖整个 body 读取）
   * 的差异是有意的：非流式读完 body 才算成功，流式拿到首块就算成功了。
   *
   * ── 为什么不在提交后再加一个"空闲超时" ──
   * 那是另一件事（防上游卡住不再发数据），判据应是"多久没有新 chunk"，
   * 而不是"总时长多久"。推理模型单步思考几十秒是合法的，用总时长当上限
   * 只会把正常请求杀掉。流式一旦提交就无法换候选，所以这里宁可把
   * 中断的判定权交还上游：它关连接，我们就如实报 502。
   */
  const controller = new AbortController();
  const timeoutError = new Error(`upstream first chunk timeout after ${timeoutMs}ms`);
  timeoutError.name = 'TimeoutError';
  const timer = setTimeout(() => controller.abort(timeoutError), timeoutMs);

  /**
   * 整个"等首 chunk"过程包在 try/finally 里：**无论从哪条分支返回，
   * 计时器都必须停掉**。
   *
   * 只在成功分支 clear 是不够的 —— 4xx / 5xx / 重定向 / empty_stream
   * 这几条早退会让定时器在函数返回后继续活着，到点对一个已经没人持有
   * 的 controller 调 abort。单次无害，但在长连接密集的场景里会累积
   * 一堆到点才释放的句柄。
   */
  try {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...opts.body, stream: true }),
        signal: controller.signal,
        redirect: 'manual',
        ...(dispatcher ? { dispatcher: dispatcher.dispatcher } : {}),
      } as RequestInit);
    } catch (err) {
      const e = err as { name?: string };
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      return {
        ok: false,
        kind: isTimeout ? 'timeout' : 'network',
        message: isTimeout ? `upstream first chunk timeout after ${timeoutMs}ms` : 'upstream network error',
        latencyMs: Date.now() - started,
      };
    }

    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        kind: 'http_4xx',
        statusCode: res.status,
        message: `upstream returned redirect ${res.status}; redirects are not followed`,
        latencyMs: Date.now() - started,
      };
    }

    if (!res.ok) {
      const retryAfter = res.headers.get('retry-after') ?? undefined;
      /**
       * 4xx 返回上游错误体摘要，帮助定位（如模型名不存在）。
       * 5xx 只给状态码 —— 上游 500 的响应体常含堆栈或内部路径。
       */
      let detail = '';
      if (res.status < 500) {
        try {
          const t = await res.text();
          detail = t.slice(0, 200);
        } catch {
          detail = '';
        }
      }
      return {
        ok: false,
        kind: res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'http_5xx' : 'http_4xx',
        statusCode: res.status,
        ...(retryAfter ? { retryAfter } : {}),
        message: `upstream ${res.status}${detail ? ': ' + detail : ''}`,
        latencyMs: Date.now() - started,
      };
    }

    const gen = parseStream(res.body);

    /**
     * ── 读首 chunk 也可能超时，必须就地归类（D-53）──
     *
     * `await doFetch()` 返回 Response 只代表**响应头**到了。真正的
     * "第一个 data 行"是在这里 `gen.next()` 时读出来的 —— 而推理型
     * 上游常常先回 200 + 头，然后安静思考二十几秒才吐第一帧。
     *
     * 若不给这一段加保护，超时触发时 abort 会打断 body 读取，
     * 异常从 `gen.next()` 直接冒出去 —— `openStream` 变成"抛异常"
     * 而不是返回 `{ ok: false, kind: 'timeout' }`。上层拿不到可 fallback
     * 的失败结论，只能当成 500 处理，于是"换候选重试"这条正常路径失效。
     *
     * 归类成 `timeout` 与 fetch 阶段超时**同义**：对调用方来说都是
     * "这个候选二十秒没给东西，换下一个"。
     */
    let first: IteratorResult<string, void>;
    try {
      first = await gen.next();
    } catch (err) {
      const e = err as { name?: string };
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      return {
        ok: false,
        kind: isTimeout ? 'timeout' : 'network',
        message: isTimeout
          ? `upstream first chunk timeout after ${timeoutMs}ms`
          : `upstream stream read failed: ${e.name ?? 'Error'}`,
        latencyMs: Date.now() - started,
      };
    }

    /**
     * 首 chunk 探测的判定点。
     *
     * 这里返回 empty_stream 而不是"成功但空"，因为调用方需要据此 fallback。
     * 如果返回成功，调用方会 writer.start()，之后就无法再切候选了。
     */
    if (first.done || !first.value) {
      return {
        ok: false,
        kind: 'empty_stream',
        message: 'upstream returned 200 but sent no data chunk',
        latencyMs: Date.now() - started,
      };
    }

    const headersOut: Record<string, string> = {};
    for (const name of ['retry-after', 'x-ratelimit-remaining-requests', 'modelscope-ratelimit-remaining']) {
      const v = res.headers.get(name);
      if (v !== null) headersOut[name] = v;
    }

    return {
      ok: true,
      firstChunk: first.value,
      rest: gen,
      status: res.status,
      headers: headersOut,
    };
  } finally {
    /**
     * 到这里首 chunk 已经到手（或本次请求已经失败）。
     *
     * 停掉计时器是**这个修复的核心**：此后上游再怎么慢、模型思考多久，
     * 都不会被我们自己的 20 秒切断。
     *
     * 注意 `controller.abort()` 之后 signal 会保持 aborted 状态，但
     * fetch 已经拿到 response 并交出了 `res.body` 的 reader —— 后续读取
     * 不受这个 signal 约束（body 流有自己的生命周期）。所以这里 stop
     * 计时器不会影响已建立的流。
     */
    clearTimeout(timer);
  }
}
