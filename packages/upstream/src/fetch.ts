/**
 * 上游投递（M1 / FR-07 / FR-16 / NFR-13 第二重）。
 *
 * 三条不可协商的约束，每条都对应一个真实事故类型：
 *
 * 1. **必须有超时**。没有超时的 fetch 会在上游挂起时把连接池耗尽，
 *    表现为"整个网关卡住"。这里用 AbortSignal.timeout，超时后立刻断开。
 * 2. **必须有响应体上限**。上游返回一个 500 MB 的 JSON 会把进程 OOM。
 *    这里边读边计数，超限立刻中断而不是读完再判断。
 * 3. **重试只对「重试有意义」的错误做**。401/403/400 重试没有任何收益，
 *    只会把配额烧得更快，并让客户端多等。只有网络错误、超时、5xx、429 才重试。
 */
import { checkUpstreamUrl, buildUpstreamUrl } from './ssrf';
import { prepareSecureDispatcher } from './dns-guard';

export type UpstreamPath = '/v1/chat/completions' | '/v1/messages' | '/v1/models';

/** 错误分类：决定「能否重试」与「能否 fallback 到下一个候选」。 */
export type UpstreamErrorKind =
  | 'timeout'
  | 'network'
  | 'http_4xx'
  | 'http_5xx'
  | 'rate_limited'
  | 'too_large'
  | 'bad_url';

export interface UpstreamFailure {
  ok: false;
  kind: UpstreamErrorKind;
  /** 给客户端看的摘要。**绝不含密钥与请求体**。 */
  message: string;
  statusCode?: number;
  /** 上游 Retry-After 原样带回（FR-16 要求透传） */
  retryAfter?: string;
  /** 本次是否做过重试，用于日志区分 */
  retried: boolean;
  latencyMs: number;
}

export interface UpstreamSuccess {
  ok: true;
  status: number;
  body: unknown;
  latencyMs: number;
  /** 上游响应头里与限流 / 配额相关的部分，供 FR-15 解析 */
  headers: Record<string, string>;
}

export type UpstreamResult = UpstreamSuccess | UpstreamFailure;

export interface DeliveryOptions {
  baseUrl: string;
  path: UpstreamPath;
  /** OpenAI: Authorization Bearer；Anthropic: x-api-key */
  authStyle: 'bearer' | 'x-api-key';
  secret: string;
  /** 上游真实模型名（不是别名） */
  body: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** 额外请求头（如 anthropic-version），由调用方按协议提供 */
  extraHeaders?: Record<string, string>;
  /** 注入点：测试里替换成 fetch 桩，生产用全局 fetch */
  fetchImpl?: typeof fetch;
}

/**
 * 默认值取自 02 文档 §5.3 的出站策略。
 *
 * 超时 30s 而不是 5s：5s 是 `/v1/models` 的目录刷新上限（轻量 GET），
 * 而推理请求本身可能跑几十秒 —— 用 5s 会把正常的慢推理全判成超时。
 */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/** 重试策略：最多 2 次（首次 + 1 次重试），退避 300ms，抖动 ±25% */
const MAX_ATTEMPTS = 2;
const BASE_BACKOFF_MS = 300;

/** 这些状态码重试有意义：上游临时故障或限流，稍后可能好 */
function retriableStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 抖动退避。
 *
 * 为什么要抖动：固定退避在多候选同时失败时会形成同步重试风暴，
 * 把所有上游在同一时刻再打一遍。±25% 足以打散这个节奏。
 */
function backoffMs(attempt: number): number {
  const base = BASE_BACKOFF_MS * 2 ** (attempt - 1);
  const jitter = base * 0.25 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

/** 逐块读取并限长，超限立刻中断（而不是读完再判断） */
async function readCapped(res: Response, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false }> {
  if (!res.body) return { ok: true, text: await res.text() };

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

/** 只挑与限流/配额相关的响应头，避免把 Set-Cookie 之类带进日志 */
const INTERESTING_HEADERS = [
  'retry-after',
  'x-ratelimit-limit-requests',
  'x-ratelimit-remaining-requests',
  'x-ratelimit-reset-requests',
  'modelscope-ratelimit-remaining',
  'modelscope-ratelimit-limit',
  'anthropic-ratelimit-requests-remaining',
];

function pickHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of INTERESTING_HEADERS) {
    const v = res.headers.get(name);
    if (v !== null) out[name] = v;
  }
  return out;
}

/**
 * 投递一次（含内部重试）。
 *
 * 返回值不抛异常 —— 因为"上游失败"是本应用的**正常控制流**
 * （要 fallback 到下一个候选），用异常表达会让每次重试都要 try/catch，
 * 且容易漏掉某个分支。统一返回结果对象，调用方按 kind 决策。
 */
export async function deliver(
  opts: DeliveryOptions
): Promise<UpstreamResult> {
  const started = Date.now();
  const check = checkUpstreamUrl(opts.baseUrl);
  if (!check.ok) {
    return {
      ok: false,
      kind: 'bad_url',
      message: `upstream url rejected: ${check.reason}`,
      retried: false,
      latencyMs: 0,
    };
  }

  const url = buildUpstreamUrl(opts.baseUrl, opts.path);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_BYTES;
  const doFetch = opts.fetchImpl ?? fetch;

  /**
   * NFR-13 第二重：DNS 解析后逐 IP 校验，并把连接**钉死**在那一个 IP 上。
   *
   * 这一步不能省，理由见 dns-guard.ts 头注释：
   * 只校验 URL 字符串的话，"校验时解析到公网、连接时解析到内网"
   * 这个窗口始终存在（DNS rebinding）。必须"校验的对象 == 连接的对象"。
   *
   * 注入 fetchImpl 时（测试场景）跳过：桩不经过真实网络，
   * 强制解析会让任何用假域名写的测试都失败，且失去测的意义。
   */
  let dispatcher: Awaited<ReturnType<typeof prepareSecureDispatcher>> | null = null;
  if (opts.fetchImpl === undefined) {
    const prepared = await prepareSecureDispatcher(opts.baseUrl, { timeoutMs });
    if (!prepared.ok) {
      return {
        ok: false,
        kind: 'bad_url',
        message: `upstream dns check rejected: ${prepared.result.reason}${prepared.result.detail ? ` (${prepared.result.detail})` : ''}`,
        retried: false,
        latencyMs: Date.now() - started,
      };
    }
    dispatcher = prepared;
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...opts.extraHeaders,
  };
  if (opts.authStyle === 'bearer') headers.authorization = `Bearer ${opts.secret}`;
  else headers['x-api-key'] = opts.secret;

  let lastFailure: UpstreamFailure | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) await sleep(backoffMs(attempt - 1));

    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(opts.body),
        signal: AbortSignal.timeout(timeoutMs),
        // 禁止跟随重定向：3xx 到内网是 SSRF 的经典绕过
        redirect: 'manual',
        /**
         * dispatcher 必须传下去，否则 fetch 会自己重新解析 DNS，
         * 我们前面的校验就白做了。这是整道防线最容易漏的一行。
         */
        ...(dispatcher ? { dispatcher: dispatcher.dispatcher } : {}),
      } as RequestInit);

      if (res.status >= 300 && res.status < 400) {
        // 明确不跟随。上游 3xx 通常是配置错误（http→https），如实报出
        lastFailure = {
          ok: false,
          kind: 'http_4xx',
          statusCode: res.status,
          message: `upstream returned redirect ${res.status}; redirects are not followed`,
          retried: attempt > 1,
          latencyMs: Date.now() - started,
        };
        continue;
      }

      if (!res.ok) {
        const capped = await readCapped(res, 64 * 1024);
        // 只取前 300 字符做摘要，且**必须脱敏**（由调用方的日志层统一做，
        // 这里不乱截断 JSON 以免破坏可读性）
        const raw = capped.ok ? capped.text.slice(0, 300) : '';
        const retryAfter = res.headers.get('retry-after') ?? undefined;
        const kind: UpstreamErrorKind =
          res.status === 429 ? 'rate_limited' : res.status >= 500 ? 'http_5xx' : 'http_4xx';

        lastFailure = {
          ok: false,
          kind,
          statusCode: res.status,
          message: `upstream ${res.status}${raw ? ': ' + raw : ''}`,
          ...(retryAfter ? { retryAfter } : {}),
          retried: attempt > 1,
          latencyMs: Date.now() - started,
        };

        // 只有可重试的才继续循环；4xx 立刻返回，省掉无意义的重试
        if (!retriableStatus(res.status)) {
          return { ...lastFailure, latencyMs: Date.now() - started };
        }
        continue;
      }

      const capped = await readCapped(res, maxBytes);
      if (!capped.ok) {
        return {
          ok: false,
          kind: 'too_large',
          message: `upstream response exceeded ${maxBytes} bytes`,
          retried: attempt > 1,
          latencyMs: Date.now() - started,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(capped.text);
      } catch {
        return {
          ok: false,
          kind: 'network',
          message: 'upstream returned non-JSON body',
          retried: attempt > 1,
          latencyMs: Date.now() - started,
        };
      }

      return {
        ok: true,
        status: res.status,
        body: parsed,
        latencyMs: Date.now() - started,
        headers: pickHeaders(res),
      };
    } catch (err) {
      const e = err as { name?: string; message?: string };
      const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
      lastFailure = {
        ok: false,
        kind: isTimeout ? 'timeout' : 'network',
        // 错误消息里可能含完整 URL（含 host 但不含密钥，因为密钥在 header），
        // 仍然只保留一句固定描述，避免泄漏内部拓扑
        message: isTimeout ? `upstream timeout after ${timeoutMs}ms` : 'upstream network error',
        retried: attempt > 1,
        latencyMs: Date.now() - started,
      };
      // 网络错误与超时可重试；其余异常（如 JSON 序列化失败）立刻返回
      if (!isTimeout && e.name !== 'TypeError') return lastFailure;
    }
  }

  return (
    lastFailure ?? {
      ok: false,
      kind: 'network',
      message: 'upstream delivery failed without a recorded error',
      retried: false,
      latencyMs: Date.now() - started,
    }
  );
}
