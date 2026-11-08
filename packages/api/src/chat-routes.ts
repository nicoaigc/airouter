/**
 * 数据面：`POST /v1/chat/completions`（FR-02 / FR-07 / FR-10 / FR-18）。
 *
 * 一次请求的完整顺序，顺序不能调换：
 *
 *   1. 取 trace_id（已由 onRequest 生成，随响应头返回）
 *   2. 校验客户端 Key（SHA-256 比对，缺失/无效/停用分别报不同码）
 *   3. 校验请求体（model 必填；messages 必须是非空数组）
 *   4. 解析 sort model → 别名，别名不存在 → 404 `model_not_found`
 *   5. 展开候选（按 Key 粒度，过滤三层 active）
 *   6. 逐个尝试 + fallback
 *   7. 归一化 usage → 写日志 → 写分钟聚合
 *   8. 返回
 *
 * 为什么第 2 步必须在第 4 步之前：如果先查别名再校验 Key，
 * 未授权请求就能通过响应差异（404 vs 401）探测出哪些别名存在。
 * 这是信息泄漏，不是性能问题。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ERROR_CODES, errorBody } from '@airouter/contracts';
import { redactText, summarizeFailures, tryCandidates, type ExpandedCandidate } from '@airouter/core';
import { deliver, openStream, type StreamOpenOptions, type StreamOpenResult, type UpstreamFailure } from '@airouter/upstream';
import {
  extractShape,
  getAccount,
  incrementRequestStats,
  reserveQuotaSlot,
  listAccountKeys,
  listAliases,
  listBindings,
  pickSecretForDelivery,
  writeRequestLog,
  type Database,
} from '@airouter/storage';
import {
  arrangeCandidates,
  type AttemptFailure,
  classifyError,
  createCircuitBreaker,
  parseRemainingQuota,
  type CircuitBreaker,
  type IdempotencyCache,
  type RateLimiter,
  type RouteOrdering,
} from '@airouter/core';
import { createSseWriter } from './sse-writer';
import { idempotencyKeyOf, runPreflight } from './preflight';
import { traceIdFor } from './trace';

export interface DataPlaneOptions {
  database: Database;
  /** 注入点：测试里替换成桩，生产用真实 deliver */
  deliverImpl?: typeof deliver;
  /** 注入点：流式打开（含首 chunk 探测）。测试用桩替换。 */
  openStreamImpl?: (o: StreamOpenOptions) => Promise<StreamOpenResult>;
  /** 允许注入时钟，便于断言日志时间 */
  now?: () => Date;
  /** 选路策略，默认按 priority（主备语义） */
  strategy?: RouteOrdering;
  /** 熔断器，默认按 (key_pk, real_model) 维度新建一个 */
  breaker?: CircuitBreaker;
  /** 每个 Key 的配额配置；不传表示不限制 */
  quota?: { windowSeconds: number; maxRequests: number };
  /**
   * 限流器（FR-13）。不传则不限流 —— 但**生产入口必须传**，
   * 否则"配了策略却不生效"会让人以为限流坏了。
   */
  limiter?: RateLimiter;
  /**
   * 幂等缓存（FR-22）。不传则不启用幂等。
   */
  idempotency?: IdempotencyCache;
}

/**
 * 请求体形状。
 *
 * 刻意不用严格 zod schema（见 validateChatBody 注释）：
 * OpenAI 请求体的扩展字段极多，严格校验会把合法请求判成非法。
 * 这里只声明路由必需的字段，其余通过索引签名透传。
 */
export interface ChatBody {
  model?: string;
  messages?: unknown[];
  stream?: boolean;
  max_tokens?: number;
  temperature?: number;
  [k: string]: unknown;
}

/**
 * 请求体校验。返回错误消息字符串，null 表示通过。
 *
 * 不复用 zod 的原因：OpenAI 请求体的扩展字段非常多（tools、response_format、
 * logprobs…），用严格 schema 会把合法请求判成非法。这里只校验路由必需的字段，
 * 其余原样透传给上游 —— 「网关不该比上游更挑剔」。
 */
function validateChatBody(body: ChatBody): string | null {
  if (typeof body.model !== 'string' || !body.model.trim()) return 'model is required';
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return 'messages must be a non-empty array';
  }
  return null;
}

export function registerDataPlane(app: FastifyInstance, opts: DataPlaneOptions): void {
  const db = opts.database;
  const doDeliver = opts.deliverImpl ?? deliver;
  const doOpenStream = opts.openStreamImpl ?? openStream;
  const now = opts.now ?? (() => new Date());
  const strategy = opts.strategy ?? 'priority';
  const breaker = opts.breaker ?? createCircuitBreaker();
  const quota = opts.quota ?? { windowSeconds: 0, maxRequests: 0 };
  const limiter = opts.limiter;
  const idempotency = opts.idempotency;

  /**
   * handler 抽成常量，两个路径注册同一个引用。
   *
   * 为什么不用"兼容路径内部再 inject 一次"：那会走两遍 onRequest（trace_id 会变），
   * 且多一次 HTTP 层开销。同一个 handler 引用是最省也最不会漂移的做法。
   */
  const chatHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const traceId = traceIdFor(req);
    const startedAt = now();
    const body = (req.body ?? {}) as ChatBody;

    /**
     * ── 1. 共用前置链：Key 校验 → 限流 → 幂等 ──────────────
     *
     * 抽到 preflight.ts 是因为 anthropic-routes.ts 里有一份几乎逐行相同的
     * 实现。当时加限流/幂等要改两处，其中一处漏了 X-RateLimit-Remaining ——
     * 这类"漏一处"的 bug 靠 review 很难发现，靠合并实现才靠得住。
     *
     * 顺序理由见 preflight.ts 头注释。
     */
    const pre = await runPreflight(req, reply, {
      db,
      limiter,
      idempotency,
      traceId,
      startedAt,
      now,
      body: body as unknown as Record<string, unknown>,
      isStream: body.stream === true,
      onRejected: async (r) => {
        await safeLog(db, {
          traceId, startedAt, endedAt: now(), statusCode: r.statusCode,
          clientKeyPk: r.clientKeyPk, errorSource: r.errorSource,
          shape: extractShape(body),
          ...(r.idempotencyKey !== undefined ? { idempotencyKey: r.idempotencyKey } : {}),
        });
      },
    });
    if (pre.handled) return pre.handled;

    const clientKeyPk = pre.clientKeyPk!;
    const idemOutcome = pre.idemOutcome ?? null;
    /** 幂等键仍需单独取出，用于成功路径落日志（对账需要首次记录也带键） */
    const idemKey = idempotencyKeyOf(req);


    /* ── 2. 请求体 ─────────────────────────────────────────── */
    const invalid = validateChatBody(body);
    if (invalid) {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 400,
        clientKeyPk: clientKeyPk, errorSource: 'bad_request',
        shape: extractShape(body),
      });
      if (idemOutcome?.kind === 'proceed') idemOutcome.fail();
      return reply.code(400).send(errorBody(ERROR_CODES.INVALID_REQUEST, invalid, traceId));
    }

    if (body.stream === true) {
      return streamHandler(req, reply, {
        traceId,
        startedAt,
        body,
        alias: String(body.model).trim(),
        clientKeyPk: clientKeyPk,
      });
    }

    const alias = String(body.model).trim();

    /* ── 3. 别名解析 ───────────────────────────────────────── */
    const aliases = await listAliases(db);
    const aliasRow = aliases.find((a) => a.alias === alias);
    if (!aliasRow || aliasRow.status !== 'active') {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk: clientKeyPk, errorSource: 'model_not_found',
        shape: extractShape(body),
      });
      if (idemOutcome?.kind === 'proceed') idemOutcome.fail();
      return reply.code(404).send(errorBody(
        ERROR_CODES.MODEL_NOT_FOUND,
        `model ${alias} not found`,
        traceId,
      ));
    }

    /* ── 4. 展开候选（Key 粒度） ───────────────────────────── */
    const bindings = await listBindings(db, alias);
    const activeBindings = bindings.filter((b) => b.status === 'active');

    const candidates: ExpandedCandidate[] = [];
    for (const b of activeBindings) {
      if (b.status !== 'active') continue;
      const account = await getAccount(db, b.accountPk);
      // 账户停用则整条分支不进入候选 —— 与 resolveCandidates 的三层过滤同源
      if (!account || account.status !== 'active') continue;

      const keys = (await listAccountKeys(db, b.accountPk)).filter((k) => k.status === 'active');
      for (const k of keys) {
        candidates.push({
          keyPk: k.keyPk,
          accountPk: b.accountPk,
          accountName: b.accountName,
          realModel: b.realModel,
          baseUrl: account.openaiBaseUrl,
          // 该账户配了 anthropic 认证风格时按它走，否则默认 bearer
          authStyle: account.anthropicAuthStyle === 'x-api-key' ? 'x-api-key' : 'bearer',
          status: 'active',
          // 同一账户下的多个 Key 共享绑定优先级：它们是同一个"备选池"，
          // 不应该因为 Key 的顺序而被排出不同优先级。
          priority: b.priority,
        });
      }
    }

    if (candidates.length === 0) {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk: clientKeyPk, errorSource: 'no_candidate',
        shape: extractShape(body),
      });
      // FR-05 验收：删掉最后一个绑定后必须返回明确的 404，而不是 500
      return reply.code(404).send(errorBody(
        ERROR_CODES.MODEL_NOT_FOUND,
        `model ${alias} has no available candidate`,
        traceId,
      ));
    }

    /* ── 5. 逐个尝试（含熔断 / 配额 / fallback） ───────────── */
    const ordered = arrangeCandidates(candidates, strategy);

    const attempt = await tryCandidates({
      candidates: ordered,
      /**
       * 跳过判断必须放在投递之前，且对每一种跳过原因分别记录。
       * 合并成一个布尔值会让运维无法判断"该等一会还是该去改配置"。
       */
      skipReason: (c) => {
        const decision = breaker.decide(c.keyPk, c.realModel);
        if (!decision.allow) {
          return decision.reason === 'probe_in_flight'
            ? 'circuit half-open: another probe is in flight'
            : 'circuit open';
        }
        /**
         * 配额检查是异步的，放在这里会让 skipReason 变成 async ——
         * 为了保持 tryCandidates 的同步判断语义，配额改为在 deliver 内部检查。
         * 见下方 deliver 的第一段。
         */
        return null;
      },
      deliver: async (c) => {
        /**
         * 配额硬预占（FR-15）。
         *
         * 与原来的软检查的区别：软检查是"先查已用量再决定"，
         * 两个并发请求会同时读到"还剩 1 个"然后都放行 —— 超发。
         * 预占用一条条件 UPSERT 把判断与写入合并，中间没有窗口。
         *
         * 预占后必须在使用完时释放：失败要还回去，否则一次上游故障
         * 会白吃掉配额，让本来还有余量的窗口被锁死。
         */
        const slot = await reserveQuotaSlot(db, {
          keyPk: c.keyPk,
          at: now(),
          config: quota,
        });
        if (!slot.granted) {
          return { ok: false, kind: 'quota_exhausted', reason: 'key quota exhausted in current window' };
        }

        const secretRow = await pickSecretForDelivery(db, c.keyPk);
        if (!secretRow) {
          // 预占了但没投递 → 必须释放，否则这个名额永久丢失
          await slot.release?.();
          return { ok: false, kind: 'skipped', reason: 'key disabled before delivery' };
        }
        if (!c.baseUrl) {
          await slot.release?.();
          return { ok: false, kind: 'bad_url', reason: 'account has no openai_base_url' };
        }

        const upstreamBody = { ...body, model: c.realModel };
        const res = await doDeliver({
          baseUrl: c.baseUrl,
          path: '/v1/chat/completions',
          authStyle: c.authStyle,
          secret: secretRow.secret,
          body: upstreamBody as Record<string, unknown>,
        });

        if (res.ok) {
          breaker.recordSuccess(c.keyPk, c.realModel);
          /**
           * FR-15：解析上游剩余配额头。当前只记入日志上下文，
           * 不落库也不改选路 —— 因为"剩余 0"本身在下一分钟就会被
           * 分钟聚合反推到，重复记录会带来两个口径。
           * 留一个明确的落点，M2 接账户级配额时再消费它。
           */
          const remaining = parseRemainingQuota(res.headers);
          if (remaining === 0) {
            console.info('[data-plane] upstream reports zero remaining quota', {
              keyPk: c.keyPk.slice(0, 8),
              model: c.realModel,
            });
          }
          return { ok: true, response: res };
        }

        /**
         * 投递失败 → 释放预占。
         *
         * 这是"预占"与"计数"的关键差别：预占的名字意味着
         * "我先占住，用不成要还回来"。忘了还的后果是
         * 一次上游故障把配额白吃光，之后即使上游恢复了也发不出去。
         */
        await slot.release?.();

        // 只有瞬时错误才计入熔断；401/400 是配置问题，不该被"保护"起来
        breaker.recordFailure(c.keyPk, c.realModel, classifyError(res.kind, res.statusCode));

        return {
          ok: false,
          kind: res.kind,
          ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
          reason: safeReason(res),
        };
      },
    });

    /* ── 6. 全部失败 ───────────────────────────────────────── */
    if (!attempt.ok) {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 503,
        clientKeyPk: clientKeyPk, errorSource: 'all_failed',
        fallbackCount: attempt.failures.length,
        shape: extractShape(body),
      });
      /**
       * 幂等：失败**不留缓存**，允许同键重试。
       *
       * 见 idempotency.ts 里 `fail` 的注释：重放失败结果会把
       * 一次上游瞬时故障放大成永久故障（调用方通常不换键重试）。
       */
      if (idemOutcome?.kind === 'proceed') idemOutcome.fail();

      return reply.code(503).send(errorBody(
        ERROR_CODES.ALL_FAILED,
        'all upstream candidates failed',
        traceId,
        { candidates: summarizeFailures(attempt.failures) },
      ));
    }

    /* ── 7. 成功收尾 ───────────────────────────────────────── */
    const upstream = attempt.response as { body: unknown; status: number };
    const usage = normalizeUsage(upstream.body);

    await safeLog(db, {
      traceId, startedAt, endedAt: now(), statusCode: 200,
      clientKeyPk: clientKeyPk, errorSource: null,
      fallbackCount: attempt.fallbackCount,
      usage,
      keyPk: attempt.candidate.keyPk,
      accountPk: attempt.candidate.accountPk,
      model: alias,
      shape: extractShape(body),
      /**
       * 首次请求也要记幂等键。
       *
       * 只有重放路径记它是不够的：对账时要能回答"这个键第一次是什么时候、
       * 打了哪个上游"，否则只看到一条 replayed 记录，无从确认
       * "首次到底转发过没有"。
       */
      idempotencyKey: idemKey,
    });

    /**
     * 幂等缓存落地：**成功才存**。
     *
     * 存的是完整响应体，只在内存里（见 idempotency.ts 头注释的 D-14 取舍）。
     * 必须放在 send 之前 —— send 之后 handler 已经返回，
     * 再调 release 会让"响应已发出但缓存还没写"出现一个竞态窗口，
     * 窗口内到达的重放请求会走 in_flight 分支拿到 409。
     */
    if (idemOutcome?.kind === 'proceed') {
      idemOutcome.release({
        statusCode: 200,
        body: upstream.body,
        contentType: 'application/json',
      });
    }

    return reply.code(200).send(upstream.body);
  };

  /**
   * 流式处理（FR-07 / FR-09）。
   *
   * 顺序是本函数全部要点，任何调换都会破坏正确性：
   *
   *   1. 解析别名 → 展开候选（与非流式相同）
   *   2. 对每个候选 openStream() —— 只拿到首 chunk，**不向客户端写一个字节**
   *   3. 首 chunk 到手 → writer.start() 提交 200 → 补写首 chunk → 转发其余
   *   4. 全部候选都没拿到首 chunk → 返回 503，且客户端收到的是干净的 JSON 错误
   *
   * 第 2 步的"不写字节"是 FR-09 的实质：一旦写了响应头，就再也无法改成 503。
   * 旧系统 RK-11 的空流问题正是因为在拿到首 chunk 前就开始了响应。
   */
  const streamHandler = async (
    req: FastifyRequest,
    reply: FastifyReply,
    ctx: { traceId: string; startedAt: Date; body: ChatBody; alias: string; clientKeyPk: string }
  ) => {
    const { traceId, startedAt, body, alias, clientKeyPk } = ctx;

    const aliases = await listAliases(db);
    const aliasRow = aliases.find((a) => a.alias === alias);
    if (!aliasRow || aliasRow.status !== 'active') {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk, errorSource: 'model_not_found', shape: extractShape(body),
      });
      return reply.code(404).send(errorBody(ERROR_CODES.MODEL_NOT_FOUND, `model ${alias} not found`, traceId));
    }

    const bindings = (await listBindings(db, alias)).filter((b) => b.status === 'active');
    const candidates: ExpandedCandidate[] = [];
    for (const b of bindings) {
      const account = await getAccount(db, b.accountPk);
      if (!account || account.status !== 'active') continue;
      const keys = (await listAccountKeys(db, b.accountPk)).filter((k) => k.status === 'active');
      for (const k of keys) {
        candidates.push({
          keyPk: k.keyPk,
          accountPk: b.accountPk,
          accountName: b.accountName,
          realModel: b.realModel,
          baseUrl: account.openaiBaseUrl,
          authStyle: account.anthropicAuthStyle === 'x-api-key' ? 'x-api-key' : 'bearer',
          status: 'active',
          priority: b.priority,
        });
      }
    }

    if (candidates.length === 0) {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 404,
        clientKeyPk, errorSource: 'no_candidate', shape: extractShape(body),
      });
      return reply.code(404).send(errorBody(
        ERROR_CODES.MODEL_NOT_FOUND, `model ${alias} has no available candidate`, traceId,
      ));
    }

    const failures: AttemptFailure[] = [];
    const ordered = arrangeCandidates(candidates, strategy);

    /* ── 阶段 A：逐个尝试直到拿到首 chunk（此时仍未写成任何响应） ── */
    for (const c of ordered) {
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

      /**
       * 配额硬预占（流式路径，与非流式同源）。
       *
       * 流式尤其需要它：一条长连接可能跑很久，
       * 软检查在长流期间完全看不到"已经有多少条在跑"。
       */
      const slot = await reserveQuotaSlot(db, { keyPk: c.keyPk, at: now(), config: quota });
      if (!slot.granted) {
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: 'quota_exhausted', reason: 'key quota exhausted in current window',
        });
        continue;
      }

      const secretRow = await pickSecretForDelivery(db, c.keyPk);
      if (!secretRow) {
        await slot.release?.();
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: 'skipped', reason: 'key disabled before delivery',
        });
        continue;
      }
      if (!c.baseUrl) {
        await slot.release?.();
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: 'bad_url', reason: 'account has no openai_base_url',
        });
        continue;
      }

      const streamed = await doOpenStream({
        baseUrl: c.baseUrl,
        path: '/v1/chat/completions',
        authStyle: c.authStyle,
        secret: secretRow.secret,
        body: { ...body, model: c.realModel } as Record<string, unknown>,
      });

      if (!streamed.ok) {
        await slot.release?.();
        breaker.recordFailure(c.keyPk, c.realModel, classifyError(streamed.kind, streamed.statusCode));
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: streamed.kind,
          ...(streamed.statusCode !== undefined ? { statusCode: streamed.statusCode } : {}),
          reason: redactText(streamed.message).slice(0, 200),
        });
        continue;
      }

      /* ── 阶段 B：首 chunk 到手，此刻才提交响应 ─────────────── */
      breaker.recordSuccess(c.keyPk, c.realModel);

      const writer = createSseWriter({
        reply,
        traceId,
        onFirstChunk: () => { /* 首 chunk 已由 openStream 保证，这里只做占位 */ },
        onTerminal: ({ status, chunks }) => {
          /**
           * 终态回调里写日志。注意这是**异步启动**，不能 await ——
           * onTerminal 是同步回调，await 会让 writer.done() 挂住。
           * 用 void 明确表示"fire and forget"，并让 safeLog 自己吞异常。
           */
          void safeLog(db, {
            traceId,
            startedAt,
            endedAt: now(),
            statusCode: status === 'ok' ? 200 : status === 'client_aborted' ? 499 : 502,
            clientKeyPk,
            keyPk: c.keyPk,
            accountPk: c.accountPk,
            model: alias,
            errorSource: status === 'ok' ? null : status === 'client_aborted' ? 'client_aborted' : 'upstream_error',
            fallbackCount: failures.length,
            shape: extractShape(body),
            stream: { chunks },
          });
        },
      });

      writer.start();
      /**
       * 首 chunk 必须补写：它已被 openStream 读掉，不补客户端就少一个。
       *
       * 用 raw 而不是 event：上游给的已经是 JSON 文本
       * （如 `{"choices":[...]}`），若再经 JSON.stringify 会变成
       * 带转义的字符串字面量，客户端解析必然失败。
       */
      writer.raw(streamed.firstChunk);

      try {
        for await (const data of streamed.rest) {
          if (data === '[DONE]') break;
          writer.raw(data);
        }
        writer.done();
      } catch (err) {
        // 流中途断了：状态码已固定为 200，只能用 error 事件告知
        writer.fail({
          code: 'upstream_error',
          message: redactText((err as Error).message).slice(0, 200),
          trace_id: traceId,
        });
      }
      return reply;
    }

    /* ── 阶段 C：全部候选都没拿到首 chunk → 干净地返回 503 ────── */
    await safeLog(db, {
      traceId, startedAt, endedAt: now(), statusCode: 503,
      clientKeyPk, errorSource: 'all_failed', fallbackCount: failures.length,
      shape: extractShape(body),
    });
    return reply.code(503).send(errorBody(
      ERROR_CODES.ALL_FAILED,
      'all upstream candidates failed before first chunk',
      traceId,
      { candidates: summarizeFailures(failures) },
    ));
  };

  /**
   * 规范路径。PRD FR-19 列出的旧前缀（/openai/v1/*、/api/v1/*）由
   * app.ts 的 rewriteLegacyPath 在路由匹配前映射到这里，并在 onRequest
   * 统一补 Deprecation / Sunset 头。这里不再逐个注册别名 —— 见 legacy-paths.ts。
   */
  app.post('/v1/chat/completions', chatHandler);
}

/** 上游失败摘要：脱敏后再出去，防止错误体里回显了密钥或内部主机名 */
function safeReason(f: UpstreamFailure): string {
  return redactText(f.message).slice(0, 200);
}

/**
 * 写日志的统一入口：失败不抛。
 *
 * 日志写失败不能影响主链路 —— 请求已经成功了，因为日志表满/锁就返回 500
 * 是典型的本末倒置。但必须打 warn，否则就成了静默丢数据。
 */
async function safeLog(
  db: Database,
  input: {
    traceId: string;
    startedAt: Date;
    endedAt: Date;
    statusCode: number;
    clientKeyPk?: string | null;
    keyPk?: string;
    accountPk?: string;
    model?: string;
    fallbackCount?: number;
    errorSource?: string | null;
    shape?: ReturnType<typeof extractShape> | null;
    usage?: { input: number; output: number; cached: number; mode: 'native' | 'estimated' | 'unknown' };
    errorMessage?: string;
    /** 流式专用：chunk 数。取值来自 SseWriter 的终态回调。 */
    stream?: { chunks: number };
    /** 幂等键（FR-22）。命中重放时也要记，便于对账 */
    idempotencyKey?: string | null;
  }
): Promise<void> {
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
      clientKeyPk: input.clientKeyPk ?? null,
      fallbackCount: input.fallbackCount ?? 0,
      errorSource: input.errorSource ?? null,
      converterVersion: null,
      idempotencyKey: input.idempotencyKey ?? null,
      usageMode: usage.mode,
      pluginId: null,
      shape: input.shape ?? null,
    });

    /**
     * 只有成功、且拿到 Key 与账户时才累加**用量**聚合。
     *
     * 注意这里的 `success: true` 是常态：能走到这一步的必然成功。
     * 所以 `request_stats_minute.success` **不能用来算成功率** ——
     * 它的分母 requests 里也只有成功请求，比值恒为 100%。
     *
     * 失败请求的账户/Key 归属是不确定的（all_failed 时根本没有单一候选），
     * 硬塞一个占位 UUID 会污染"按账户看用量"这个维度的正确性。
     * 因此成败口径统一走 `request_logs`（见 readSuccessRate）：
     * 那张表记录每一次请求，且 is_success 由 statusCode 推导。
     *
     * 一句话：**聚合表管"用了多少"，明细表管"成了没有"。**
     */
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
    // 明确打 warn 而不是静默：丢一条日志本身不可怕，不知道自己在丢才可怕
    console.warn('[data-plane] failed to write request log', {
      traceId: input.traceId,
      error: (err as Error).message,
    });
  }
}

/**
 * usage 归一化（FR-17）。
 *
 * OpenAI 把缓存命中放在 `prompt_tokens_details.cached_tokens`，
 * 部分供应商放在顶层 `cached_tokens`，还有的把它**单独报**而不含在 prompt_tokens 里。
 * 三种口径混在一起会让"缓存命中率 > 100%"——这正是旧系统踩过的坑。
 *
 * 本函数统一约定：`input` 含 cached，且 `cached ≤ input`。
 */
export function normalizeUsage(body: unknown): {
  input: number;
  output: number;
  cached: number;
  mode: 'native' | 'estimated' | 'unknown';
} {
  const b = body as Record<string, unknown> | null;
  const u = b?.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') {
    return { input: 0, output: 0, cached: 0, mode: 'unknown' };
  }

  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

  const prompt = num(u.prompt_tokens);
  const completion = num(u.completion_tokens);
  const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = Math.max(
    num(details?.cached_tokens),
    num(u.cached_tokens),
    num(u.cache_read_input_tokens),
  );

  /**
   * prompt_tokens 可能已含 cached（OpenAI 口径），也可能不含（部分兼容供应商）。
   * 判据不是猜，而是用 cached 与 prompt 的关系：若 cached > prompt，
   * 说明它被单独报了，必须折回；否则视为已含。
   */
  const inputTotal = cached > prompt ? prompt + cached : prompt;
  const cachedFinal = Math.min(cached, inputTotal);

  return { input: inputTotal, output: completion, cached: cachedFinal, mode: 'native' };
}
