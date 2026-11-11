/**
 * Anthropic 协议入口：`POST /anthropic/v1/messages`（FR-08）。
 *
 * 为什么单独一个文件而不是塞进 chat-routes.ts：
 * chat-routes.ts 已经 680 行（NFR-12 上限 800），再加两条协议分支会顶到上限。
 * 更重要的是**协议差异是集中的**：请求体形状、响应体形状、SSE 事件序列
 * 三处全不同，混在同一个 handler 里会让每个 if 都在问"现在是哪个协议"。
 *
 * 复用而非重写的部分（这些是协议无关的，重写必然漂移）：
 *   - 客户端 Key 校验、trace_id、本机边界
 *   - 别名解析、候选展开、优先级排序、熔断、配额
 *   - 请求日志与用量归一化
 *
 * 必须分开的部分：
 *   - 请求体校验（字段名完全不同：`max_tokens` vs `max_completion_tokens`）
 *   - 上游路径（`/v1/messages` vs `/v1/chat/completions`）
 *   - 认证头风格（Anthropic 用 `x-api-key`，OpenAI 用 `Authorization: Bearer`）
 *   - 响应与流的形状
 *
 * 一个关键设计决定：**上游协议由账户配置决定，不由客户端决定**。
 * 客户端打 `/anthropic/v1/messages`，若候选账户配了 `anthropicBaseUrl`，
 * 就原样转发给 Anthropic（零转换）；若只配了 `openaiBaseUrl`，
 * 才做 Anthropic→OpenAI 的转换。这样"客户端协议"与"上游协议"解耦，
 * 同一个别名可以同时挂着两种上游。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  arrangeCandidates,
  createRoundRobinCursor,
  createInflightTracker,
  type RoundRobinCursor,
  type InflightTracker,
  classifyError,
  createCircuitBreaker,
  redactText,
  type AttemptFailure,
  type ExpandedCandidate,
  type IdempotencyCache,
  type RateLimiter,
  type RouteOrdering,
} from '@airouter/core';
import { createRuntimePluginRegistry, type RuntimePluginRegistry } from '@airouter/plugins';
import {
  AnthropicStreamEncoder,
  anthropicRequestToOpenAi,
  openAiResponseToAnthropic,
  type AnthropicRequest,
} from '@airouter/protocols';
import {
  deliver,
  openStream,
  type StreamOpenOptions,
  type StreamOpenResult,
} from '@airouter/upstream';
import {
  extractShape,
  incrementRequestStats,
  isKeyQuotaExhausted,
  listAliases,
  pickSecretForDelivery,
  writeRequestLog,
  type Database,
  type RequestShape,
} from '@airouter/storage';
import { createSseWriter } from './sse-writer';
import { expandCandidates } from './candidate-expand';
import { isTerminalFailure } from './stop-signal';
import { isPluginLocalFailure, pluginFetchFor, type PluginBridgeDeps } from './plugin-bridge';
import { runPreflight } from './preflight';
import { traceIdFor } from './trace';

export interface AnthropicPlaneOptions {
  database: Database;
  deliverImpl?: typeof deliver;
  openStreamImpl?: (o: StreamOpenOptions) => Promise<StreamOpenResult>;
  now?: () => Date;
  strategy?: RouteOrdering;
  breaker?: ReturnType<typeof createCircuitBreaker>;
  /** round_robin 游标；不传则各自新建（测试隔离用） */
  rrCursor?: RoundRobinCursor;
  /**
   * 运行时插件注册表（D-31）。不传表示"这个构建没装配运行时插件"，
   * 于是 `plugin:<id>` 账户的候选会明确报 `plugin_not_loaded`。
   */
  runtimePlugins?: RuntimePluginRegistry;
  /**
   * 在途计数（least_conn 的度量基础）；不传则各自新建。
   *
   * 必须与 OpenAI 入口共用同一个实例：两条协议打同一批 Key，
   * 各自计数会让「Key 上真实压着 6 条」在每侧都只看到 3 条。
   */
  inflight?: InflightTracker;
  quota?: { windowSeconds: number; maxRequests: number };
  /** 限流器（FR-13），与 OpenAI 入口共用同一个实例 */
  limiter?: RateLimiter;
  /** 幂等缓存（FR-22），与 OpenAI 入口共用同一个实例 */
  idempotency?: IdempotencyCache;
}

/** Anthropic 请求体的最小校验（字段名与 OpenAI 完全不同） */
function validateAnthropicBody(body: Record<string, unknown>): string | null {
  if (typeof body.model !== 'string' || body.model.trim() === '') {
    return '`model` is required and must be a non-empty string';
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return '`messages` is required and must be a non-empty array';
  }
  /**
   * max_tokens 在 Anthropic 是**必填**。这里不替客户端补默认值 ——
   * 补了会让上游按我们编的上限截断，而客户端不知道是谁截的。
   * 明确 400 让客户端改，比静默截断好。
   */
  if (body.max_tokens === undefined) {
    return '`max_tokens` is required by the Anthropic protocol';
  }
  if (typeof body.max_tokens !== 'number' || body.max_tokens <= 0) {
    return '`max_tokens` must be a positive number';
  }
  return null;
}

const ADMIN_SAFE_MESSAGE = 'invalid request body';

export function registerAnthropicRoutes(app: FastifyInstance, opts: AnthropicPlaneOptions): void {
  const db = opts.database;
  const doDeliver = opts.deliverImpl ?? deliver;
  const doOpenStream = opts.openStreamImpl ?? openStream;
  const now = opts.now ?? (() => new Date());
  const strategy = opts.strategy ?? 'priority';
  const breaker = opts.breaker ?? createCircuitBreaker();
  /** round_robin 游标：默认共享一个，保证跨请求轮转（见 rr-cursor.ts） */
  const rrCursor = opts.rrCursor ?? createRoundRobinCursor();
  /** 在途计数：默认共享一个，least_conn 才有意义（见 inflight.ts） */
  const inflight = opts.inflight ?? createInflightTracker();
  const pluginDeps: PluginBridgeDeps = {
    db,
    registry: opts.runtimePlugins ?? createRuntimePluginRegistry(),
  };
  const quota = opts.quota ?? { windowSeconds: 0, maxRequests: 0 };
  const limiter = opts.limiter;
  const idempotency = opts.idempotency;

  /** 日志写入：与 chat-routes 同源逻辑，失败不抛 */
  async function safeLog(input: {
    traceId: string;
    startedAt: Date;
    endedAt: Date;
    statusCode: number;
    clientKeyPk: string | null;
    errorSource: string | null;
    fallbackCount?: number;
    usage?: { input: number; output: number; cached: number; mode: 'native' | 'estimated' | 'unknown' };
    keyPk?: string;
    accountPk?: string;
    model?: string;
    shape?: RequestShape | null;
    stream?: { chunks: number };
    idempotencyKey?: string | null;
  }): Promise<void> {
    const usage = input.usage ?? { input: 0, output: 0, cached: 0, mode: 'unknown' as const };
    try {
      await writeRequestLog(db, {
        traceId: input.traceId,
        startedAt: input.startedAt,
        endedAt: input.endedAt,
        statusCode: input.statusCode,
        inputTokens: usage.input,
        outputTokens: usage.output,
        cachedTokens: usage.cached,
        keyPk: input.keyPk ?? null,
        clientKeyPk: input.clientKeyPk,
        fallbackCount: input.fallbackCount ?? 0,
        errorSource: input.errorSource,
        converterVersion: null,
        idempotencyKey: input.idempotencyKey ?? null,
        usageMode: usage.mode,
        pluginId: null,
        shape: input.shape ?? null,
      });

      if (input.statusCode === 200 && input.keyPk && input.accountPk && input.clientKeyPk && input.model) {
        await incrementRequestStats(db, {
          bucketUtc: input.endedAt,
          model: input.model,
          accountPk: input.accountPk,
          clientKeyPk: input.clientKeyPk,
          keyPk: input.keyPk,
          usageMode: usage.mode,
          success: true,
          inputTokens: usage.input,
          outputTokens: usage.output,
          cachedTokens: usage.cached,
          latencyMs: input.endedAt.getTime() - input.startedAt.getTime(),
        });
      }
    } catch (err) {
      console.warn('[anthropic-plane] failed to write request log', {
        traceId: input.traceId,
        error: (err as Error).message,
      });
    }
  }

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const traceId = traceIdFor(req);
    const startedAt = now();
    const body = (req.body ?? {}) as Record<string, unknown>;

    /**
     * ── 1. 共用前置链：Key 校验 → 限流 → 幂等 ──────────────
     *
     * 与 OpenAI 入口**同一份实现**（preflight.ts）。
     * 之前这里是逐行复制的一份，代价是加限流时漏了
     * X-RateLimit-Remaining 的返回 —— 合并实现才消掉这类漏项。
     *
     * 缓存键里含 clientKeyPk，所以两条协议入口之间不会互相命中重放 ——
     * 这是刻意的：同一个键从两个协议打过来，语义上是两个不同的请求。
     */
    const pre = await runPreflight(req, reply, {
      db,
      limiter,
      idempotency,
      traceId,
      startedAt,
      now,
      body,
      isStream: body.stream === true,
      onRejected: async (r) => {
        await safeLog({
          traceId, startedAt, endedAt: now(), statusCode: r.statusCode,
          clientKeyPk: r.clientKeyPk, errorSource: r.errorSource,
          ...(r.idempotencyKey !== undefined ? { idempotencyKey: r.idempotencyKey } : {}),
        });
      },
    });
    if (pre.handled) return pre.handled;

    const clientKeyPk = pre.clientKeyPk!;
    const idemOutcome = pre.idemOutcome ?? null;


    /* ── 2. 请求体（Anthropic 形状）────────────────────────────── */
    const invalid = validateAnthropicBody(body);
    if (invalid) {
      await safeLog({
        traceId, startedAt, endedAt: now(), statusCode: 400,
        clientKeyPk: clientKeyPk, errorSource: 'bad_request',
      });
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, invalid, traceId));
    }

    const alias = String(body.model).trim();

    /* ── 3. 别名 ───────────────────────────────────────────────── */
    const aliases = await listAliases(db);
    const aliasRow = aliases.find((a) => a.alias === alias);
    if (!aliasRow || aliasRow.status !== 'active') {
      await safeLog({
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk: clientKeyPk, errorSource: 'model_not_found',
      });
      return reply.code(404).send(errorBody(ERROR_CODES.MODEL_NOT_FOUND, `model ${alias} not found`, traceId));
    }

    /**
     * ── 4. 候选展开 ──────────────────────────────────────────
     *
     * 与 OpenAI 入口共用 `expandCandidates`，差异通过三个钩子表达：
     *  - `pickBaseUrl`：`anthropicBaseUrl` 有值 → 优先走 Anthropic 原生
     *    （零转换、最保真），否则退回 `openaiBaseUrl` 并做转换
     *  - `pickAuthStyle`：原生默认 `x-api-key`，账户显式配 `bearer` 时以配置为准
     *  - `extra`：标注 `protocol`，决定后续走哪条上游路径
     */
    const candidates = (await expandCandidates(db, alias, {
      defaultAuthStyle: 'x-api-key',
      pickAuthStyle: (v) => (v === 'bearer' ? 'bearer' : 'x-api-key'),
      pickBaseUrl: (a) =>
        typeof a.anthropicBaseUrl === 'string' && a.anthropicBaseUrl.length > 0
          ? a.anthropicBaseUrl
          : a.openaiBaseUrl,
      extra: (a) => ({
        protocol: (typeof a.anthropicBaseUrl === 'string' && a.anthropicBaseUrl.length > 0
          ? 'anthropic'
          : 'openai') as 'anthropic' | 'openai',
      }),
    })) as unknown as Array<ExpandedCandidate & { protocol: 'anthropic' | 'openai' }>;

    if (candidates.length === 0) {
      await safeLog({
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk: clientKeyPk, errorSource: 'no_candidate',
      });
      return reply.code(404).send(errorBody(
        ERROR_CODES.MODEL_NOT_FOUND, `model ${alias} has no available candidate`, traceId,
      ));
    }

    const isStream = body.stream === true;
    const ordered = arrangeCandidates(candidates, strategy, {
      rrCursor: (groupKey, size) => rrCursor.next(alias + '::' + groupKey, size),
      /* least_conn 的度量：与非流式同源，按 Key 的在途条数排序 */
      inflight: (c) => inflight.get(c.keyPk),
    });

    if (isStream) {
      return handleStream(req, reply, { traceId, startedAt, body, alias, clientKeyPk: clientKeyPk, ordered });
    }
    return handleBuffered(reply, { traceId, startedAt, body, alias, clientKeyPk: clientKeyPk, ordered });

    /* ══════ 非流式 ══════ */
    async function handleBuffered(
      reply2: FastifyReply,
      ctx: {
        traceId: string;
        startedAt: Date;
        body: Record<string, unknown>;
        alias: string;
        clientKeyPk: string;
        ordered: typeof candidates;
      },
    ) {
      const failures: AttemptFailure[] = [];
      for (const c of ctx.ordered) {
        const decision = breaker.decide(c.keyPk, c.realModel);
        if (!decision.allow) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: 'skipped',
            reason: decision.reason === 'probe_in_flight'
              ? 'circuit half-open: another probe is in flight'
              : 'circuit open',
          });
          continue;
        }

        if (quota.maxRequests > 0) {
          const exhausted = await isKeyQuotaExhausted(db, { keyPk: c.keyPk, at: now(), config: quota });
          if (exhausted) {
            failures.push({
              keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
              kind: 'quota_exhausted', reason: 'key quota exhausted in current window',
            });
            continue;
          }
        }

        /* 运行时插件账户（D-31）：在取 secret 之前判断，理由见 plugin-bridge.ts */
        const target = await pluginFetchFor(pluginDeps, c);
        if (!target.ok) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: target.kind, reason: target.reason,
          });
          continue;
        }
        const pluginFetch = target.fetch;

        const secretRow = await pickSecretForDelivery(db, c.keyPk);
        if (!secretRow && !pluginFetch) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: 'skipped', reason: 'key disabled before delivery',
          });
          continue;
        }

        /**
         * 上游请求体：按协议分支。
         * 原生化时只需改 model（真实模型名），其余字段原样转发 ——
         * 任何多余的"整理"都会丢掉 Anthropic 的扩展字段。
         */
        const upstreamPath = c.protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
        const upstreamBody = c.protocol === 'anthropic'
          ? { ...ctx.body, model: c.realModel, stream: false }
          : anthropicRequestToOpenAi({
              ...(ctx.body as unknown as AnthropicRequest),
              model: c.realModel,
            }).value;

        /**
         * 在途计数（least_conn）：投递前 begin、拿到结果即 release。
         * 用 `.finally()` 保证 `doDeliver` 内部重试抛出时也会释放 ——
         * 泄漏会让该 Key 的在途数只增不减，从此再不会被 least_conn 选中，
         * 且日志里没有任何痕迹。
         */
        const releaseInflight = inflight.begin(c.keyPk);
        const res = await doDeliver({
          baseUrl: c.baseUrl!,
          path: upstreamPath,
          authStyle: c.authStyle,
          /* 插件账户的 secret 在 fetch 闭包里；插件会覆盖 authorization 头 */
          secret: secretRow?.secret ?? '',
          body: upstreamBody as Record<string, unknown>,
          ...(pluginFetch ? { fetchImpl: pluginFetch as never } : {}),
        }).finally(releaseInflight);

        if (!res.ok) {
          /* 插件本地失败不记熔断（见 plugin-bridge.ts），理由同 OpenAI 侧 */
          if (!isPluginLocalFailure(res.kind)) {
            breaker.recordFailure(c.keyPk, c.realModel, classifyError(res.kind, res.statusCode));
          }
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: res.kind,
            ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
            reason: redactText(res.message).slice(0, 200),
          });
          /* 429 = 账号级（同账号 Key 共享配额），400/413/422 = 请求级。见 route.ts */
          if (isTerminalFailure(res.kind, res.statusCode)) break;
          continue;
        }

        breaker.recordSuccess(c.keyPk, c.realModel);

        /**
         * 响应体：原生 Anthropic 直接透传；OpenAI 上游要转成 Anthropic 形状。
         *
         * 注意 `legalizeAnthropicResponse`：即使是原生透传，也要补
         * usage 里缺失的字段 —— Anthropic 官方总有值，但兼容层常常漏，
         * 漏了会让下游 SDK 报 "usage.input_tokens is undefined"。
         */
        const usage = c.protocol === 'anthropic'
          ? normalizeAnthropicUsage(res.body)
          : (() => {
              const converted = openAiResponseToAnthropic(
                res.body as Parameters<typeof openAiResponseToAnthropic>[0],
              ).value;
              return {
                payload: converted,
                usage: {
                  input: converted.usage?.input_tokens ?? 0,
                  output: converted.usage?.output_tokens ?? 0,
                  cached: converted.usage?.cache_read_input_tokens ?? 0,
                  mode: 'native' as const,
                },
              };
            })();

        const payload = c.protocol === 'anthropic'
          ? {
              ...(res.body as unknown as Record<string, unknown>),
              /**
               * 补的是 `usage` **子对象**，不是整个响应体。
               *
               * 这里踩过一次：把 normalizeAnthropicUsage 返回的 `payload`
               * （整个响应体）传给了 legalizeUsage，于是它去读
               * `body.input_tokens`（不存在）→ 补出 0/0，
               * 客户端拿到的 usage 全是 0 —— 账单看起来像"网关没算"，
               * 而真实用量明明从上游传回来了。
               */
              usage: legalizeUsage((res.body as unknown as { usage?: unknown }).usage),
            }
          : (usage as { payload: unknown }).payload;

        await safeLog({
          traceId: ctx.traceId, startedAt: ctx.startedAt, endedAt: now(), statusCode: 200,
          clientKeyPk: ctx.clientKeyPk, errorSource: null,
          fallbackCount: failures.length,
          usage: (usage as { usage: { input: number; output: number; cached: number; mode: 'native' | 'estimated' | 'unknown' } }).usage,
          keyPk: c.keyPk, accountPk: c.accountPk, model: ctx.alias,
          shape: extractShape(ctx.body),
        });

        /**
         * 幂等缓存落地（成功才存，且只在内存）。
         * 必须在 send 之前，理由见 chat-routes 里同一处注释。
         */
        if (idemOutcome?.kind === 'proceed') {
          idemOutcome.release({ statusCode: 200, body: payload, contentType: 'application/json' });
        }

        return reply2.code(200).send(payload);
      }

      await safeLog({
        traceId: ctx.traceId, startedAt: ctx.startedAt, endedAt: now(), statusCode: 503,
        clientKeyPk: ctx.clientKeyPk, errorSource: 'all_failed',
        fallbackCount: failures.length,
        shape: extractShape(ctx.body),
      });
      if (idemOutcome?.kind === 'proceed') idemOutcome.fail();
      return reply2.code(503).send(errorBody(
        ERROR_CODES.ALL_FAILED,
        'all upstream candidates failed',
        ctx.traceId,
        { candidates: summarize(failures) },
      ));
    }

    /* ══════ 流式 ══════ */
    async function handleStream(
      _req: FastifyRequest,
      reply2: FastifyReply,
      ctx: {
        traceId: string;
        startedAt: Date;
        body: Record<string, unknown>;
        alias: string;
        clientKeyPk: string;
        ordered: typeof candidates;
      },
    ) {
      const failures: AttemptFailure[] = [];
      for (const c of ctx.ordered) {
        const decision = breaker.decide(c.keyPk, c.realModel);
        if (!decision.allow) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: 'skipped',
            reason: decision.reason === 'probe_in_flight'
              ? 'circuit half-open: another probe is in flight'
              : 'circuit open',
          });
          continue;
        }

        /* 运行时插件账户（D-31）：在取 secret 之前判断，理由见 plugin-bridge.ts */
        const target = await pluginFetchFor(pluginDeps, c);
        if (!target.ok) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: target.kind, reason: target.reason,
          });
          continue;
        }
        const pluginFetch = target.fetch;

        const secretRow = await pickSecretForDelivery(db, c.keyPk);
        if (!secretRow && !pluginFetch) {
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: 'skipped', reason: 'key disabled before delivery',
          });
          continue;
        }

        const upstreamPath = c.protocol === 'anthropic' ? '/v1/messages' : '/v1/chat/completions';
        const upstreamBody = c.protocol === 'anthropic'
          ? { ...ctx.body, model: c.realModel, stream: true }
          : anthropicRequestToOpenAi({
              ...(ctx.body as unknown as AnthropicRequest),
              model: c.realModel,
            }).value;

        /**
         * 在途计数：流式请求的占用从"打开"持续到"整条流结束"。
         * 若像非流式那样一打开就释放，least_conn 会认为该 Key 空闲，
         * 把后续请求继续压到它身上 —— 那正是 round_robin 在长流下的失效方式。
         */
        const releaseInflight = inflight.begin(c.keyPk);

        const streamed = await doOpenStream({
          baseUrl: c.baseUrl!,
          path: upstreamPath,
          authStyle: c.authStyle,
          /* 插件账户的 secret 在 fetch 闭包里；插件会覆盖 authorization 头 */
          secret: secretRow?.secret ?? '',
          body: upstreamBody as Record<string, unknown>,
          ...(pluginFetch ? { fetchImpl: pluginFetch as never } : {}),
        });

        if (!streamed.ok) {
          releaseInflight();
          /* 插件本地失败不记熔断（见 plugin-bridge.ts） */
          if (!isPluginLocalFailure(streamed.kind)) {
            breaker.recordFailure(c.keyPk, c.realModel, classifyError(streamed.kind, streamed.statusCode));
          }
          failures.push({
            keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
            kind: streamed.kind,
            ...(streamed.statusCode !== undefined ? { statusCode: streamed.statusCode } : {}),
            reason: redactText(streamed.message).slice(0, 200),
          });
          /* 429 = 账号级，400/413/422 = 请求级。见 route.ts classifyStopSignal */
          if (isTerminalFailure(streamed.kind, streamed.statusCode)) break;
          continue;
        }

        breaker.recordSuccess(c.keyPk, c.realModel);

        const writer = createSseWriter({
          reply: reply2,
          traceId: ctx.traceId,
          /**
           * Anthropic 协议不发 `data: [DONE]` —— 它的结束信号是
           * `message_stop` 事件。两条协议分支都要设 false：
           * 原生透传时上游自己会发 message_stop，我们不该再追加；
           * 转换时状态机的 finalize 已经发了。
           */
          emitDone: false,
          onTerminal: ({ status, chunks }) => {
            /* 在途计数在终态释放：流真正结束才算该 Key 空闲（幂等） */
            releaseInflight();
            void safeLog({
              traceId: ctx.traceId,
              startedAt: ctx.startedAt,
              endedAt: now(),
              statusCode: status === 'ok' ? 200 : status === 'client_aborted' ? 499 : 502,
              clientKeyPk: ctx.clientKeyPk,
              keyPk: c.keyPk,
              accountPk: c.accountPk,
              model: ctx.alias,
              errorSource: status === 'ok' ? null : status === 'client_aborted' ? 'client_aborted' : 'upstream_error',
              fallbackCount: failures.length,
              shape: extractShape(ctx.body),
              stream: { chunks },
            });
          },
        });

        writer.start();

        if (c.protocol === 'anthropic') {
          /**
           * 原生 Anthropic 上游：事件序列已经合规，**原样透传**。
           * 这里刻意不做任何解析重写 —— 多转一手就会丢掉我们还不认识的
           * 新事件类型（Anthropic 迭代很快），而客户端能自己处理。
           */
          writer.raw(streamed.firstChunk);
          try {
            for await (const data of streamed.rest) {
              if (data === '[DONE]') break;
              writer.raw(data);
            }
            writer.done();
          } catch (err) {
            writer.fail({
              code: 'upstream_error',
              message: redactText((err as Error).message).slice(0, 200),
              trace_id: ctx.traceId,
            });
          }
          return reply2;
        }

        /**
         * OpenAI 上游 → 需要把扁平 chunk 还原成 Anthropic 分块事件序列。
         *
         * 首 chunk 也要经过编码器，不能直接 raw 出去 ——
         * 它是 OpenAI 形状的，客户端解析会失败。
         */
        const encoder = new AnthropicStreamEncoder({
          id: `msg_${ctx.traceId.slice(0, 24)}`,
          model: ctx.alias,
        });

        const emit = (chunk: Record<string, unknown>) => {
          for (const ev of encoder.encode(chunk)) {
            writer.raw(JSON.stringify(ev.data), ev.event);
          }
        };

        try {
          emit(parseChunk(streamed.firstChunk));
          for await (const data of streamed.rest) {
            if (data === '[DONE]') break;
            emit(parseChunk(data));
          }
          // 正常结束但上游没给 finish_reason：补收尾，否则客户端一直等
          for (const ev of encoder.finalize()) {
            writer.raw(JSON.stringify(ev.data), ev.event);
          }
          writer.done();
        } catch (err) {
          // 中途断开：必须发完整收尾事件，让客户端知道流结束了
          for (const ev of encoder.finalize()) {
            writer.raw(JSON.stringify(ev.data), ev.event);
          }
          writer.fail({
            code: 'upstream_error',
            message: redactText((err as Error).message).slice(0, 200),
            trace_id: ctx.traceId,
          });
        }
        return reply2;
      }

      await safeLog({
        traceId: ctx.traceId, startedAt: ctx.startedAt, endedAt: now(), statusCode: 503,
        clientKeyPk: ctx.clientKeyPk, errorSource: 'all_failed',
        fallbackCount: failures.length,
        shape: extractShape(ctx.body),
      });
      return reply2.code(503).send(errorBody(
        ERROR_CODES.ALL_FAILED,
        'all upstream candidates failed before first chunk',
        ctx.traceId,
        { candidates: summarize(failures) },
      ));
    }
  };

  /**
   * 规范路径（PRD FR-19）：/v1/*。
   * /anthropic/v1/* 是兼容路径，由 app.ts 的 rewriteLegacyPath 映射到这里
   * 并补弃用头；此处不再把 /v1/messages 反过来当兼容入口。
   */
  app.post('/v1/messages', handler);
}

/* ── 辅助 ── */

/** 极简 JSON 解析：chunk 不合法时返回空对象而不是抛错（抛错会中断整条流） */
function parseChunk(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * usage 补齐：兼容层常漏字段，缺了会让 SDK 报 undefined。
 *
 * 参数收 `unknown` 而不是 `Record`：调用方手里的可能是 AnthropicResponse
 * 这类"有明确接口但没有索引签名"的类型，收窄会让每个调用点都写一次断言。
 * 这里只读几个已知字段，用 unknown 更贴合实际用途。
 */
function legalizeUsage(u: unknown): Record<string, unknown> {
  const o = (u ?? {}) as Record<string, unknown>;
  return {
    input_tokens: Number(o.input_tokens ?? 0),
    output_tokens: Number(o.output_tokens ?? 0),
    ...(o.cache_read_input_tokens !== undefined
      ? { cache_read_input_tokens: Number(o.cache_read_input_tokens) }
      : {}),
  };
}

function summarize(failures: AttemptFailure[]) {
  return failures.map((f) => ({
    key: String(f.keyPk).slice(0, 8),
    account: f.accountName,
    model: f.realModel,
    kind: f.kind,
    ...(f.statusCode !== undefined ? { status: f.statusCode } : {}),
    reason: f.reason,
  }));
}

/**
 * Anthropic 原生响应的 usage 归一化。
 *
 * 与 `normalizeUsage`（OpenAI 口径）分开的原因：两边"input"的定义不同。
 *   OpenAI 的 prompt_tokens **含** cached
 *   Anthropic 的 input_tokens **不含** cache_read_input_tokens
 *
 * 混用会导致缓存命中的请求 token 数算错：把 Anthropic 的 input_tokens
 * 加上 cache_read 再折回，会得到比上游真实用量更大的数，
 * 看起来像"网关偷加 token"。这正是旧系统 RK-13 的问题。
 */
export function normalizeAnthropicUsage(body: unknown): {
  payload: Record<string, unknown>;
  usage: { input: number; output: number; cached: number; mode: 'native' | 'estimated' | 'unknown' };
} {
  const b = body as Record<string, unknown> | null;
  const payload = (b ?? {}) as Record<string, unknown>;
  const u = payload.usage as Record<string, unknown> | undefined;

  const num = (v: unknown): number =>
    (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

  if (!u || typeof u !== 'object') {
    /**
     * 上游没给 usage：标 unknown 而不是 0。
     * 记成 0 会让"token 用量突然归零"看起来像流量掉了，
     * 而实际是上游没报。mode 字段就是用来区分这两件事的。
     */
    return { payload, usage: { input: 0, output: 0, cached: 0, mode: 'unknown' } };
  }

  const inputRaw = num(u.input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheCreate = num(u.cache_creation_input_tokens);

  /**
   * 网关内部的统一口径是「input 含 cached」。
   * 所以这里把 cache_read + cache_creation 折回 input，
   * 与 OpenAI 侧口径对齐，让统计表里两种协议的数是可加的。
   *
   * 注意：**只影响网关内部统计**，发给客户端的 payload 保持原样
   * （Anthropic 客户端期望 input_tokens 不含 cache）。
   */
  const inputTotal = inputRaw + cacheRead + cacheCreate;

  return {
    payload,
    usage: {
      input: inputTotal,
      output: num(u.output_tokens),
      cached: Math.min(cacheRead + cacheCreate, inputTotal),
      mode: 'native',
    },
  };
}

export { ADMIN_SAFE_MESSAGE };
