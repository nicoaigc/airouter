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
 * 默认首 chunk 超时 20 秒。
 *
 * 为什么不是 30s（非流式默认）：流式请求的使用者期待"马上开始看到字"，
 * 20 秒还没吐第一个字，多半是上游排队或模型在长思考 —— 此时切到备用候选
 * 比继续等更符合使用者的实际诉求。这个数值是估算，需按真实上游校准。
 */
const DEFAULT_FIRST_CHUNK_TIMEOUT_MS = 20_000;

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

  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...opts.body, stream: true }),
      signal: AbortSignal.timeout(timeoutMs),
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
  const first = await gen.next();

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
}
