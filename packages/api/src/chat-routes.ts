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
import { redactText, summarizeFailures, tryCandidates, classifyStopSignal, type ExpandedCandidate } from '@airouter/core';

import { deliver, openStream, type UpstreamFailure } from '@airouter/upstream';
import {
  extractShape,
  reserveQuotaSlot,
  listAliases,
  pickSecretForDelivery,
} from '@airouter/storage';
import {
  arrangeCandidates,
  createInflightTracker,
  createRoundRobinCursor,
  type AttemptFailure,
  classifyError,
  createCircuitBreaker,
  parseRemainingQuota,
} from '@airouter/core';
import { createRuntimePluginRegistry } from '@airouter/plugins';
import { createSseWriter } from './sse-writer';
import { isTerminalFailure } from './stop-signal';
import { type ChatBody, type DataPlaneOptions, validateChatBody } from './chat-body';
import { expandCandidates } from './candidate-expand';
import {
  isPluginLocalFailure,
  PLUGIN_DELIVERY_TIMEOUT_MS,
  pluginFetchFor,
  type PluginBridgeDeps,
} from './plugin-bridge';
import { normalizeUsage } from './usage';
import { createStreamUsageTap } from './stream-usage';
import { prefetchUntilCommittable } from './stream-commit';
import { safeLog } from './safe-log';
import { createGuardedWriter } from './tool-integrity';
import { filterByCircuit } from './candidate-filter';
import { idempotencyKeyOf, runPreflight } from './preflight';
import { traceIdFor } from './trace';

export function registerDataPlane(app: FastifyInstance, opts: DataPlaneOptions): void {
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
    ...(opts.responsesChannels ? { responsesChannels: opts.responsesChannels } : {}),
  };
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
    /**
     * 三层过滤（绑定 / 账户 / Key）抽到 candidate-expand.ts ——
     * 这段逻辑与 Anthropic 入口几乎逐行相同，写两遍就会漂移。
     *
     * 认证风格：该账户配了 `x-api-key` 时按它走，否则默认 bearer。
     * 不能一律按 OpenAI 协议默认 —— 有些兼容层要求 Bearer。
     */
    const candidates: ExpandedCandidate[] = await expandCandidates(db, alias, {
      defaultAuthStyle: 'bearer',
      pickAuthStyle: (v) => (v === 'x-api-key' ? 'x-api-key' : 'bearer'),
    });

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
    /**
     * round_robin 的 offset 必须跨请求递增；不传 rrCursor 时恒为 0，
     * 那正是「每次都打第一个 Key」的根因。分组键 alias+priority 保留主备语义。
     *
     * least_conn 额外需要 `inflight`：它按「当前压着几条请求」排序，
     * 而不是按「发过多少请求」。长流场景下这两者会明显分叉 ——
     * 一条慢流还占着 Key A 时，round_robin 已经把 A 又排到了第一位。
     */
    const ordered = arrangeCandidates(candidates, strategy, {
      rrCursor: (groupKey, size) => rrCursor.next(`${alias}::${groupKey}`, size),
      inflight: (c) => inflight.get(c.keyPk),
    });

    const attempt = await tryCandidates({
      candidates: ordered,
      /* 跳过原因分别记录：合并成一个布尔值会让运维无法判断"该等还是该改配置" */
      skipReason: (c) => {
        const decision = breaker.decide(c.keyPk, c.realModel);
        if (!decision.allow) {
          return decision.reason === 'probe_in_flight'
            ? 'circuit half-open: another probe is in flight'
            : `circuit open${decision.retryAfterMs ? ` (~${Math.ceil(decision.retryAfterMs / 1000)}s left)` : ''}`;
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

        /* 运行时插件账户（D-31）：在取 secret 之前判断，理由见 plugin-bridge.ts */
        const target = await pluginFetchFor(pluginDeps, c);
        if (!target.ok) {
          await slot.release?.();
          return { ok: false, kind: target.kind, reason: target.reason };
        }
        const pluginFetch = target.fetch;

        const secretRow = await pickSecretForDelivery(db, c.keyPk);
        if (!secretRow && !pluginFetch) {
          // 预占了但没投递 → 必须释放，否则这个名额永久丢失
          await slot.release?.();
          return { ok: false, kind: 'skipped', reason: 'key disabled before delivery' };
        }
        if (!c.baseUrl) {
          await slot.release?.();
          return { ok: false, kind: 'bad_url', reason: 'account has no openai_base_url' };
        }

        const upstreamBody = { ...body, model: c.realModel };
        /**
         * 在途计数：**投递前 begin、settle 后 release**。
         *
         * 用 `.finally()` 而不是"成功与失败分支各写一次"：`doDeliver` 内部有
         * 重试与超时，任何未预料到的抛出都会跳过手写的释放 ——
         * 而泄漏的方向是"该 Key 的在途数只增不减"，它从此再不会被
         * least_conn 选中。这种失效在日志里完全没有痕迹，必须靠结构保证。
         */
        const releaseInflight = inflight.begin(c.keyPk);
        const res = await doDeliver({
          baseUrl: c.baseUrl,
          path: '/v1/chat/completions',
          authStyle: c.authStyle,
          /**
           * 插件账户没有可用的固定 secret（凭据在插件 fetch 的闭包里），
           * 传空串：`deliver` 会照常拼 `Bearer `，而插件 fetch 在
           * 发请求前会用自己的 token **覆盖** authorization 头
           * （见各插件的 `setOfficialChatHeaders`）。
           * 不传 `secretRow!` 是因为它可能是 null。
           */
          secret: secretRow?.secret ?? '',
          body: upstreamBody as Record<string, unknown>,
          ...(pluginFetch
            ? {
                fetchImpl: pluginFetch as never,
                /* 多步协议的插件 fetch（如 catpaw 的 round→event→turn）需要
                 * 比普通 HTTP 往返更长的窗口，见 plugin-bridge 的常量注释 */
                timeoutMs: PLUGIN_DELIVERY_TIMEOUT_MS,
              }
            : {}),
        }).finally(releaseInflight);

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

        /**
         * 只有瞬时错误才计入熔断；401/400 是配置问题，不该被"保护"起来。
         *
         * 插件侧的本地失败（没登录 / 续期失败 / 插件没加载）**也不记**：
         * 它们表达的是"插件还没准备好"，不是"这条上游 Key 坏了"。
         * 记进去会按 auth 类冻结 1 小时 —— 使用者登录完还得干等一小时，
         * 而重启进程立刻就好，排查时完全对不上因果。
         */
        if (!isPluginLocalFailure(res.kind)) {
          breaker.recordFailure(c.keyPk, c.realModel, classifyError(res.kind, res.statusCode),
            { kind: res.kind, ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}) });
        }

        /**
         * 是否「换候选也没用」：429 是账号级（同账号 Key 共享配额），
         * 400/413/422 是请求级。见 core/route.ts classifyStopSignal ——
         * 不判的实测后果是 7 个 Key 各重试 3 次，424 秒才返回。
         */
        const stop = classifyStopSignal(res.kind, res.statusCode);

        return {
          ok: false,
          kind: res.kind,
          ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
          reason: safeReason(res),
          ...stop,
        };
      },
    });

    /* ── 6. 全部失败 ───────────────────────────────────────── */
    if (!attempt.ok) {
      await safeLog(db, {
        traceId, startedAt, endedAt: now(), statusCode: 503,
        clientKeyPk: clientKeyPk, errorSource: 'all_failed',
        fallbackCount: attempt.failures.length,
        failureCandidates: summarizeFailures(attempt.failures),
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
      accountName: attempt.candidate.accountName,
      model: alias,
      realModel: attempt.candidate.realModel,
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
   * 流式处理（FR-07 / FR-09）。顺序即正确性：
   *   1. 解析别名 → 展开候选
   *   2. openStream() 只拿首 chunk，**不向客户端写一个字节**
   *   3. 预读确认健康 → 提交 200 → 写出缓冲 → 转发其余
   *   4. 全部候选失败 → 干净 503（客户端收到 JSON 错误，不是半截 SSE）
   *
   * 第 2/3 步的「先不写」是 FR-09 的实质：写了响应头就再也无法改成 503。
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

    const candidates: ExpandedCandidate[] = await expandCandidates(db, alias, {
      defaultAuthStyle: 'bearer',
      pickAuthStyle: (v) => (v === 'x-api-key' ? 'x-api-key' : 'bearer'),
    });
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
    /**
       * round_robin 的起始偏移必须**跨请求**递增，否则等于没轮转。
       *
       * 分组键用 alias + priority：同优先级组内轮转，跨优先级仍按主备语义。
       * 不传 rrCursor 时 arrangeCandidates 内部 offset 恒为 0 ——
       * 这正是之前「每次都打第一个 Key」的根因。
       */
      const ordered = arrangeCandidates(candidates, strategy, {
        rrCursor: (groupKey, size) => rrCursor.next(`${alias}::${groupKey}`, size),
        /* least_conn 的度量：流式请求的占用时长从"打开"持续到"流结束" */
        inflight: (c) => inflight.get(c.keyPk),
      });

    /* ── 阶段 A：逐个尝试直到拿到首 chunk（此时仍未写成任何响应） ── */
    /* 熔断过滤 + 全部跳过时降级放行一个（语义见 candidate-filter.ts） */
    const filtered = filterByCircuit(ordered, breaker);
    for (const s of filtered.skipped) {
      failures.push({
        keyPk: s.candidate.keyPk,
        accountName: s.candidate.accountName,
        realModel: s.candidate.realModel,
        kind: 'skipped',
        reason: s.reason,
      });
    }

    for (const c of filtered.passable) {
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

      /* 运行时插件账户（D-31）：与非流式同源，理由见 plugin-bridge.ts */
      const target = await pluginFetchFor(pluginDeps, c);
      if (!target.ok) {
        await slot.release?.();
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: target.kind, reason: target.reason,
        });
        /* 插件侧"没登录"不是这个 Key 坏了，不记熔断（见 plugin-bridge.ts） */
        continue;
      }
      const pluginFetch = target.fetch;

      const secretRow = await pickSecretForDelivery(db, c.keyPk);
      if (!secretRow && !pluginFetch) {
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

      /**
       * 在途计数（least_conn）：**从打开流开始，到整条流结束才释放**。
       *
       * 这里与非流式路径的关键差别：非流式在 `deliver` 返回时就释放，
       * 而流式请求的"占用"一直持续到最后一个 chunk。如果像非流式那样
       * 一打开就释放，least_conn 会认为这条 Key 空闲，把下一条请求也
       * 压到它身上 —— 那正是 round_robin 在长流场景下的失效方式，
       * 等于白加这个策略。
       *
       * release 本身幂等（见 inflight.ts），所以下列所有出口都能放心调用，
       * 包括终态回调与异常路径可能重复触发的情况。
       */
      const releaseInflight = inflight.begin(c.keyPk);

      const streamed = await doOpenStream({
        baseUrl: c.baseUrl,
        path: '/v1/chat/completions',
        authStyle: c.authStyle,
        /* 插件账户的 secret 在 fetch 闭包里；插件会覆盖 authorization 头 */
        secret: secretRow?.secret ?? '',
        body: { ...body, model: c.realModel } as Record<string, unknown>,
        ...(pluginFetch ? { fetchImpl: pluginFetch as never } : {}),
      });

      if (!streamed.ok) {
        releaseInflight();
        await slot.release?.();
        /* 插件本地失败不记熔断，理由同非流式路径 */
        if (!isPluginLocalFailure(streamed.kind)) {
          breaker.recordFailure(c.keyPk, c.realModel, classifyError(streamed.kind, streamed.statusCode),
            { kind: streamed.kind, ...(streamed.statusCode !== undefined ? { statusCode: streamed.statusCode } : {}) });
        }
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: streamed.kind,
          ...(streamed.statusCode !== undefined ? { statusCode: streamed.statusCode } : {}),
          reason: redactText(streamed.message).slice(0, 200),
        });
        /**
         * 流式同样要判「换候选有没有用」：429 会让同账号 7 个 Key 各撞一次
         * （配额共享），而流式每次还带 20s 首块超时，比非流式更慢。
         * 语义见 core/route.ts 的 classifyStopSignal。
         */
        if (isTerminalFailure(streamed.kind, streamed.statusCode)) break;
        continue;
      }

      /* ── 阶段 B：首 chunk 到手，但**先不提交响应** ─────────────
       *
       * 旧实现在这里立刻 `writer.start()`，状态码从此钉死 200。
       * 后果（用户实测反馈）：上游在第二个块之后就断流时，网关只能发一个
       * error 事件，客户端已收到的半截 tool_call 无法回收 ——
       * **agent 于是"做了一半"**。
       *
       * 现在改为「预读提交」：先缓冲若干 chunk 确认流是健康的，再一次性
       * 写出去。预读窗口内断流 → 换下一个候选重来，客户端无感
       * （一个字节都没发过，仍能正常返回 503 或直接成功）。
       *
       * 判定逻辑在 `stream-commit.ts`，那里有完整的取舍说明。
       */
      breaker.recordSuccess(c.keyPk, c.realModel);

      /* 预读：确认流健康才提交。三种结局都要处理（见 stream-commit.ts） */
      const prefetch = await prefetchUntilCommittable(streamed.firstChunk, streamed.rest, {
        redact: redactText,
      });

      if (prefetch.kind === 'broke') {
        /* 预读窗口内断流 —— 此刻一个字节都没发出去，可以换候选重来 */
        releaseInflight();
        await slot.release?.();
        breaker.recordFailure(c.keyPk, c.realModel, classifyError('network', undefined), { kind: 'network' });
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: 'network',
          reason: `stream broke during prefetch: ${prefetch.reason}`,
        });
        continue;
      }

      if (prefetch.kind === 'empty') {
        /* 只有心跳、没有内容 —— 对 agent 等于没干活，换候选 */
        releaseInflight();
        await slot.release?.();
        breaker.recordFailure(c.keyPk, c.realModel, classifyError('empty_stream', undefined), { kind: 'empty_stream' });
        failures.push({
          keyPk: c.keyPk, accountName: c.accountName, realModel: c.realModel,
          kind: 'empty_stream',
          reason: `upstream streamed no content (${prefetch.fillerChunks} filler chunk(s), done=${prefetch.sawDone})`,
        });
        continue;
      }

      /* ── 阶段 C：确认健康，此刻才提交响应 ─────────────────── */
      const committedAt = now();

      /**
       * 失败原因标记，供 onTerminal 区分「断流」与「tool_call 损坏」。
       *
       * 两者都是 502，但处理建议完全不同：
       *  - 断流：重试有价值，且大概率要换候选
       *  - tool_call 损坏：重试整条请求（同一候选通常就行）
       * 把两者混成一个 `upstream_error` 会让看板无法回答
       * 「到底是网络差，还是上游模型输出坏了」。
       */
      let failureSource: 'upstream_error' | 'tool_call_invalid' = 'upstream_error';

      const writer = createSseWriter({
        reply,
        traceId,
        firstChunkAt: committedAt,
        onTerminal: ({ status, chunks }) => {
          /**
           * 在途计数在这里才释放 —— 流的"占用"到此刻才真正结束。
           *
           * 放在终态回调而不是 `try/finally` 里，是因为正常路径下
           * `settleStream()` 返回后 handler 仍需把 reply 交回 Fastify，
           * 而从"最后一个 chunk 写出"到"连接关闭"之间还有可观测的间隔。
           * 用终态作为边界，least_conn 看到的就是真实占用区间。
           *
           * 幂等，重复释放无害（`client_aborted` 与 `done` 可能先后触发）。
           */
          releaseInflight();
          /**
           * 终态回调里写日志。注意这是**异步启动**，不能 await ——
           * onTerminal 是同步回调，await 会让 writer.done() 挂住。
           * 用 void 明确表示"fire and forget"，并让 safeLog 自己吞异常。
           */
          void safeLog(db, {
            traceId,
            startedAt,
            firstChunkAt: committedAt,
            endedAt: now(),
            statusCode: status === 'ok' ? 200 : status === 'client_aborted' ? 499 : 502,
            clientKeyPk,
            keyPk: c.keyPk,
            accountPk: c.accountPk,
            accountName: c.accountName,
            model: alias,
            realModel: c.realModel,
            /**
             * usage 只在成功时才有意义：失败/中断的流拿不到上游的
             * 统计块，硬报 0 会让人以为"这次请求没消耗 token"，
             * 而真相是"我们不知道"——交给 `mode: 'unknown'` 表达。
             */
            ...usageTap.forLog(status === 'ok'),
            errorSource: status === 'ok'
              ? null
              : status === 'client_aborted'
                ? 'client_aborted'
                : failureSource,
            fallbackCount: failures.length,
            shape: extractShape(body),
            stream: { chunks },
          });
        },
      });

      /**
       * tool_call 完整性校验（§17）。
       *
       * 旁路观察每个发出去的 chunk，流结束时判定 `arguments` 是否是合法 JSON。
       * 这一步防的是「预读救不了」的那种坏法：流完整结束、HTTP 200、
       * 但上游给的参数本身就是残的 —— agent 解析即崩。
       */
      const guarded = createGuardedWriter(writer, traceId);

      writer.start();
      /** usage 旁路采集（D-54），实现与理由见 `stream-usage.ts` */
      const usageTap = createStreamUsageTap();
      // 把预读缓冲一次性写出。用 raw 而不是 event：上游给的已经是 JSON 文本，
      // 再 JSON.stringify 会变成带转义的字符串字面量，客户端必然解析失败。
      for (const chunk of prefetch.buffered) {
        usageTap.feed(chunk);
        guarded.emit(chunk);
      }

      /**
       * 收尾统一走这里：先校验 tool_call 完整性，再决定发 `[DONE]` 还是错误。
       *
       * 顺序不能反：一旦发了 `[DONE]`，客户端就认为这条流成功了，
       * 之后再报错它不会看。
       */
      const settleStream = (): FastifyReply => {
        const verdict = guarded.finish();
        if (verdict.ok) {
          writer.done();
        } else {
          /**
           * 坏 tool_call：发可重试错误，**不发 [DONE]**。
           *
           * `retryable: true` 的意义：agent 应该整条重发，而不是把
           * 残缺参数喂给工具。这与「上游 500」不同 —— 那种情况下重试
           * 未必有意义，而这里明确是"这次输出坏了，再要一遍大概率是好的"。
           */
          failureSource = 'tool_call_invalid';
          writer.fail(verdict.errorBody);
        }
        return reply;
      };

      /**
       * 两种情况都不需要再去读 `rest`：
       *  - `sawDone`：预读时已经看到 `[DONE]`，整条流真的结束了
       *  - `streamEnded`：生成器已耗尽（有内容但没发 `[DONE]`，属上游不规范）
       * 直接收尾即可，否则会去 next() 一个已耗尽的生成器。
       */
      if (prefetch.sawDone || prefetch.streamEnded) {
        return settleStream();
      }

      try {
        for (;;) {
          const next = await prefetch.rest.next();
          if (next.done) break;
          const data = next.value;
          if (data === '[DONE]') break;
          usageTap.feed(data);
          guarded.emit(data);
        }
        return settleStream();
      } catch (err) {
        /**
         * 提交之后才断流 —— 此时状态码已经是 200，无法再换候选
         * （客户端已经收到部分内容，重来会重复输出）。
         * 只能如实发 error 事件，并让日志记成 502 便于统计。
         */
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
      failureCandidates: summarizeFailures(failures),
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
