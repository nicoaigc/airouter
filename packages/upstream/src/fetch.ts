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
  /**
   * 单次投递（含所有重试与退避等待）的总时长预算，默认 45 s。
   *
   * 存在的理由：重试次数 × 单次超时 = 最坏等待时间。3 × 30 s = 90 s
   * 会让客户端早已放弃、连接白占。预算到了就停手，把「慢」封在上界内。
   */
  retryBudgetMs?: number;
  /** 额外请求头（如 anthropic-version），由调用方按协议提供 */
  extraHeaders?: Record<string, string>;
  /** 注入点：测试里替换成 fetch 桩，生产用全局 fetch */
  fetchImpl?: typeof fetch;
  /**
   * 注入点：替换退避等待的实现，**仅供测试**。
   *
   * 为什么需要它：重试从 2 次提到 3 次后，`fetch.test.ts` 的实际等待从约 2 s
   * 涨到 9.5 s，而这些秒级等待对「重试了几次、用没用 Retry-After」的断言
   * 毫无贡献 —— 只是白等。注入成零等待后，同一个文件回到 1 s 内，
   * 门禁才有余地继续加用例。
   *
   * 生产环境**绝不要传**：传了等于取消退避，会把重试风暴直接打到上游。
   */
  sleepImpl?: (ms: number) => Promise<void>;
}

/**
 * 默认值取自 02 文档 §5.3 的出站策略。
 *
 * 超时 30s 而不是 5s：5s 是 `/v1/models` 的目录刷新上限（轻量 GET），
 * 而推理请求本身可能跑几十秒 —— 用 5s 会把正常的慢推理全判成超时。
 */
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 重试策略：**同一候选最多 3 次尝试**（首次 + 2 次重试）。
 *
 * ── 为什么从 2 次提到 3 次 ──
 * 需求方明确指出：部分供应商（尤其聚合型/中转型）**本身不稳定，同一次请求
 * 常要打两三次才成功**。原项目（AIProvider）的 `UPSTREAM_429_MAX_RETRIES = 3`
 * 就是为此存在 —— 它整套复杂度里很大一部分都在处理「不稳定上游」，
 * 而不是处理协议转换。
 *
 * 只用 2 次尝试时，遇到「两次都抖」的供应商就直接 503 了，
 * 而此时换候选往往也救不了（同一家供应商、同一批 Key）。
 *
 * 为什么不是 5 次或更多：重试次数与用户等待时间直接相乘。
 * 3 次 + 1s/2s 退避，最坏情况额外等待约 3 s，用户还能接受；
 * 再多就会让「本来只是慢一点」的请求变成「转圈半分钟」。
 */
const MAX_ATTEMPTS = 3;

/**
 * 退避基准。第 n 次重试 = `500ms * 2^(n-1)` → 500ms、1s。
 *
 * 第一档取 500ms 而不是 1s：常见抖动（连接重置、瞬时 503）往往几十到几百
 * 毫秒就恢复，等 1s 是白等。真正持续的故障会靠第二档 1s 兜住。
 */
const BASE_BACKOFF_MS = 500;

/**
 * 单次请求（含所有重试）的总时长预算。
 *
 * 「怕慢」的落地方式：重试不是无限制的。每次尝试本身还有 `timeoutMs` 上限，
 * 但 3 次 × 30s = 90s 会让客户端早已超时、连接白白占着 —— 所以另设
 * **重试预算**：一旦下一次退避之后可能超出预算，就不再重试，
 * 直接返回当前失败，让上层换候选或如实报错。
 *
 * 取 45s：约等于「1.5 倍单次超时」，够覆盖一次慢响应 + 一次重试，
 * 又不至于让用户等超过常见 SDK 默认超时（多数客户端 60s）。
 */
const DEFAULT_RETRY_BUDGET_MS = 45_000;

/** 退避上限。Retry-After 再大也不真的等那么久，否则等于挂起请求。 */
const MAX_BACKOFF_MS = 30_000;

/** 这些状态码重试有意义：上游临时故障，稍后可能好 */
function retriableStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

/**
 * 429 是否值得在**同一个 Key 上**重试。
 *
 * ── 结论：不值得。这是 424 秒等待的真正病根 ──
 * 实测现场：一个 2 MiB 请求撞 `429 tpm exhausted`（TPM = 每分钟 token 数）。
 * 我们的重试策略把它当普通瞬时错误，于是**同一个 Key 重试 3 次、每次最多
 * 30s 超时** → 单候选 60.5 秒；乘 7 个候选 = **424 秒**，结论却与第一次
 * 就返回完全一样。
 *
 * 为什么对同一 Key 重试一定无效：
 *  - `tpm exhausted` / `rps exhausted` 是**分钟级窗口**的计数。500ms、1s 的
 *    指数退避完全落在同一个窗口内，重试必然继续 429。
 *  - 上游若真给了 `Retry-After`，`fetch.ts` 已经会遵守（那是明确指令）；
 *    没给就说明它自己也不知道何时恢复 —— 猜一个秒级等待纯属浪费。
 *
 * 为什么**不能**因此放弃换候选：
 * 限流是 **Key 级独立配额**，不是账号级。同账号 7 个 Key 逐一直测的结果：
 *     aeb6415b -> 429 rps exhausted
 *     886f2eb9 -> OK
 *     d34a6af4 -> OK
 *     另 4 个 -> 429 tpm exhausted
 * **2 个正常、5 个被限流** —— 换到没被限流的 Key 立刻就能成功。
 *
 * 所以正确处置是：**本 Key 立刻放弃（不再重试），交给上层换下一个 Key**。
 * 代价从"每个候选 60 秒"降到"每个候选一次往返"。
 *
 * 只有当上游**明确给了 `Retry-After`** 时才等待重试 —— 那说明它知道
 * 窗口何时结束，等是值得的；且 `MAX_BACKOFF_MS` 会夹住上限。
 */
function shouldRetrySameKey(status: number, hasRetryAfter: boolean): boolean {
  if (status === 429) return hasRetryAfter;
  return retriableStatus(status);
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
  return Math.min(MAX_BACKOFF_MS, Math.max(0, Math.round(base + jitter)));
}

/**
 * 解析上游 `Retry-After`（秒数或 HTTP-date），返回毫秒。
 *
 * ── 为什么必须真的用它 ──
 * 限流型供应商（429）返回 `Retry-After` 是在明确告诉我们「别在这个时刻来」。
 * 无视它、按自己的固定节奏重试，结果是**每次重试都继续撞限流**，
 * 三次全部失败，看起来像供应商挂了 —— 其实只是我们没听它的。
 * 原项目的 `parse_retry_after` + `request_with_429_backoff` 正是为此存在。
 *
 * 两种格式都要支持（RFC 7231）：`Retry-After: 5` 与
 * `Retry-After: Wed, 21 Oct 2015 07:28:00 GMT`。
 * 解析不出来就返回 null，由调用方退回指数退避。
 */
export function parseRetryAfterMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;

  // 形式一：delta-seconds
  if (/^\d+$/.test(text)) {
    const sec = Number(text);
    // 0 是有意义的（"马上可以再来"），但上限仍要夹住
    return Math.min(MAX_BACKOFF_MS, sec * 1000);
  }

  // 形式二：HTTP-date
  const at = Date.parse(text);
  if (Number.isNaN(at)) return null;
  const delta = at - Date.now();
  // 已过去的时间按 0 处理：说明现在就能重试
  return Math.min(MAX_BACKOFF_MS, Math.max(0, delta));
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

  /**
   * 重试预算起算点。用它而不是逐次累加，是因为真实耗时还包括 DNS 解析、
   * 连接建立、响应体读取 —— 只算 sleep 会低估总时长。
   */
  const retryStarted = Date.now();
  const retryBudgetMs = opts.retryBudgetMs ?? DEFAULT_RETRY_BUDGET_MS;
  const doSleep = opts.sleepImpl ?? sleep;

  /** 下一次重试要等多久：优先听上游的 Retry-After，否则指数退避。 */
  let nextDelayMs: number | null = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const delay = nextDelayMs ?? backoffMs(attempt - 1);
      /**
       * 预算检查在 sleep **之前**：如果等完这次退避就已经超出预算，
       * 那就没必要再等 —— 等待本身就是浪费，直接返回上一次失败。
       * 这也是「怕慢」的具体落地：宁可如实报错，也不让请求挂在那里。
       */
      const spent = Date.now() - retryStarted;
      if (spent + delay > retryBudgetMs) {
        return {
          ...(lastFailure ?? {
            ok: false as const,
            kind: 'network' as const,
            message: 'upstream retry budget exhausted',
            retried: true,
            latencyMs: Date.now() - started,
          }),
          message: (lastFailure?.message ?? 'upstream failed') + ' (retry budget exhausted)',
          retried: true,
          latencyMs: Date.now() - started,
        };
      }
      await doSleep(delay);
      nextDelayMs = null;
    }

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
        // 这里也要丢体，否则连接池里的 socket 不会被释放（长稳会漏句柄）
        void res.body?.cancel().catch(() => {});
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
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfter = retryAfterHeader ?? undefined;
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

        /**
         * 重试的等待时长**优先听上游的 `Retry-After`**。
         *
         * 这是「不稳定/受限供应商」场景下最容易被忽略的一点：
         * 上游返回 `Retry-After: 3` 是在明确说「3 秒后再来」。
         * 若我们仍按 500ms 重试，等于每次都撞在同一堵墙上 ——
         * 三次重试全部失败，最终对外表现为「供应商不可用」，
         * 而真实原因是我们没听它的节奏。
         *
         * ── 为什么不能只认 429 ──
         * 最初只对 429 读这个头，受控实测立刻暴露问题：
         * mock 上游返回 `503 + Retry-After: 1`（这是**非常常见**的组合，
         * 网关型/中转型供应商的过载保护通常用 503 而非 429），
         * 我们的退避却仍是 514ms 的指数退避，完全无视了它要求的 1s。
         * 结果就是「重试打在它明确说别来的时刻」，大概率继续 503。
         *
         * 所以：**任何可重试的状态码，只要带了 Retry-After 就遵守**。
         * 解析失败（缺头/格式怪）时退回指数退避，不阻断重试。
         */
        {
          const fromUpstream = parseRetryAfterMs(retryAfterHeader);
          if (fromUpstream !== null) nextDelayMs = fromUpstream;
        }

        /**
         * 是否继续在**同一个 Key** 上重试。
         *
         * 429 默认不重试（理由见 `shouldRetrySameKey`：限流是分钟级窗口，
         * 秒级退避必然还在同一窗口内）。但上游给了 `Retry-After` 时按它等 ——
         * 那是"我知道什么时候恢复"的明确信号。
         *
         * 不重试 ≠ 放弃请求：直接返回失败，让上层换下一个 Key。
         * 实测同账号 7 个 Key 里有 2 个是好的，换过去立刻成功。
         */
        const willRetry = shouldRetrySameKey(res.status, retryAfter !== undefined);
        if (!willRetry) {
          return {
            ...lastFailure,
            retried: attempt > 1,
            latencyMs: Date.now() - started,
          };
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
