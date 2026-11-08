/**
 * 数据面两个协议入口的**共用前置链**（Key 校验 → 限流 → 幂等）。
 *
 * 为什么要抽出来：`chat-routes.ts` 与 `anthropic-routes.ts` 里这三段
 * 逻辑几乎逐行相同（只是错误文案略有差异）。以前是各写一遍，
 * 后果是每加一个特性要改两处 —— 而这次加限流与幂等时就是改了两处，
 * 其中一处漏了 `X-RateLimit-Remaining` 的返回（只有一处带）。
 *
 * ★ 两个文件的差异点也必须留在这个文件里，不能靠调用方自己拼：
 *   差异只有"能不能用 Bearer 头"（Anthropic 官方用 x-api-key，
 *   但部分第三方客户端用 Bearer，所以两个都要认）。
 *
 * ★ 顺序是 **Key → 限流 → 幂等**，每一步都有理由：
 *   1. Key 校验必须在最前：未授权请求不该消耗限流额度，
 *      否则攻击者能用无效 Key 把合法客户端的额度刷光。
 *   2. 限流在幂等之前：重复请求不该消耗额度（它没真的发出去），
 *      但也不该完全绕过限流 —— 否则用同一个键无限打可以白占资源。
 *   3. 幂等在请求体校验之前：一个发畸形请求的失控客户端同样该被
 *      幂等约束（虽然它不会成功，但会占住 in_flight 状态位）。
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createHash } from 'node:crypto';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import {
  fingerprintRequest,
  shouldUseIdempotency,
  type IdempotencyCache,
  type RateLimiter,
} from '@airouter/core';
import { findClientKeyByHash, type Database } from '@airouter/storage';

/** 客户端 Key 提取。两种头都认：x-api-key（Anthropic 惯例）与 Bearer（OpenAI 惯例） */
export function extractClientKey(req: FastifyRequest): string | null {
  const xApiKey = req.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim() !== '') return xApiKey.trim();

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const t = auth.slice('Bearer '.length).trim();
    if (t) return t;
  }
  return null;
}

/**
 * SHA-256 客户端 Key 哈希。
 *
 * 必须两个入口**同一算法**，否则同一把 Key 在一条路径上有效、
 * 另一条上 401 —— 这种 bug 的排查成本极高，症状看着像"协议实现有问题"。
 *
 * 显式写 `utf8`：默认也是 utf8，但写出来是给后来者的约束 ——
 * 改编码会让已存的哈希全部失效，而症状是"所有 Key 突然都无效"。
 */
export function hashClientKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export interface PreflightResult {
  /** 通过时返回解析出的客户端 Key 主键 */
  clientKeyPk?: string;
  /** 通过时返回幂等会话（未启用幂等时为 null） */
  idemOutcome?: ReturnType<IdempotencyCache['begin']> | null;
  /** 请求已在内部被处理（返回了响应），调用方应当直接 return */
  handled?: FastifyReply;
}

export interface PreflightOptions {
  db: Database;
  limiter?: RateLimiter | undefined;
  idempotency?: IdempotencyCache | undefined;
  traceId: string;
  startedAt: Date;
  now: () => Date;
  /** 请求体（用于算幂等指纹与取 model 做限流分桶） */
  body: Record<string, unknown>;
  /** 是否流式（流式不参与幂等） */
  isStream: boolean;
  /** 落日志的钩子（调用方提供，因为它要写自己的字段） */
  onRejected: (input: {
    statusCode: number;
    clientKeyPk: string | null;
    errorSource: string;
    idempotencyKey?: string | null;
  }) => Promise<void>;
}

/**
 * 执行共用的前置检查链。
 *
 * 返回 `handled` 时表示已经给客户端发出了响应（401/429/409/422/重放），
 * 调用方必须直接 return 那个 reply，不能再继续往下走。
 */
export async function runPreflight(
  req: FastifyRequest,
  reply: FastifyReply,
  opts: PreflightOptions,
): Promise<PreflightResult> {
  /* ── 1. 客户端 Key ── */
  const rawKey = extractClientKey(req);
  if (!rawKey) {
    await opts.onRejected({ statusCode: 401, clientKeyPk: null, errorSource: 'client_key_missing' });
    reply.code(401).send(errorBody(
      ERROR_CODES.CLIENT_KEY_MISSING,
      'client key required (x-api-key or Authorization: Bearer <key>)',
      opts.traceId,
    ));
    return { handled: reply };
  }

  const clientKey = await findClientKeyByHash(opts.db, hashClientKey(rawKey));
  if (!clientKey) {
    /**
     * 无效与停用返回同一个码和统一文案。
     * 分开报会让持有者能区分"Key 不存在"与"Key 被停用"，
     * 后者等于告诉攻击者"你的 Key 曾经有效"。
     */
    await opts.onRejected({ statusCode: 401, clientKeyPk: null, errorSource: 'client_key_invalid' });
    reply.code(401).send(errorBody(ERROR_CODES.CLIENT_KEY_INVALID, 'invalid client key', opts.traceId));
    return { handled: reply };
  }

  const clientKeyPk = clientKey.clientKeyPk;

  /* ── 2. 限流 ── */
  if (opts.limiter && opts.limiter.size > 0) {
    const verdict = opts.limiter.check({
      clientKeyPk,
      model: String(opts.body.model ?? ''),
    });

    if (!verdict.allowed) {
      await opts.onRejected({ statusCode: 429, clientKeyPk, errorSource: 'rate_limit' });
      reply.header('Retry-After', String(verdict.retryAfterSeconds ?? 1));
      reply.code(429).send(errorBody(
        ERROR_CODES.RATE_LIMIT,
        `rate limit exceeded; retry after ${verdict.retryAfterSeconds ?? 1}s`,
        opts.traceId,
        {
          strategy: verdict.strategy,
          ...(verdict.remaining !== undefined ? { remaining: verdict.remaining } : {}),
        },
      ));
      return { handled: reply };
    }

    /**
     * 剩余额度回给客户端。这一行曾经只在 OpenAI 入口有，
     * Anthropic 入口漏了 —— 抽出共用链的直接收益就是消掉这类漏项。
     */
    if (verdict.remaining !== undefined) {
      reply.header('X-RateLimit-Remaining', String(verdict.remaining));
    }
    if (verdict.strategy) reply.header('X-RateLimit-Strategy', verdict.strategy);
  }

  /* ── 3. 幂等 ── */
  const idemKeyRaw = req.headers['idempotency-key'];
  const idemKey = typeof idemKeyRaw === 'string' && idemKeyRaw.trim() !== '' ? idemKeyRaw.trim() : null;
  const idemDecision = shouldUseIdempotency({ idempotencyKey: idemKey, isStream: opts.isStream });

  let idemOutcome: PreflightResult['idemOutcome'] = null;

  if (opts.idempotency && idemDecision.use && idemKey) {
    idemOutcome = opts.idempotency.begin({
      clientKeyPk,
      idempotencyKey: idemKey,
      fingerprint: fingerprintRequest(opts.body),
    });

    if (idemOutcome.kind === 'replay') {
      await opts.onRejected({
        statusCode: idemOutcome.statusCode,
        clientKeyPk,
        errorSource: 'idempotent_replay',
        idempotencyKey: idemKey,
      });
      reply.header('Idempotency-Replayed', 'true');
      reply.header('Idempotency-Age', String(idemOutcome.ageSeconds));
      reply.code(idemOutcome.statusCode).send(idemOutcome.body);
      return { handled: reply };
    }

    if (idemOutcome.kind === 'in_flight') {
      /**
       * 同键的另一个请求正在处理中 → 409 而不是 429。
       * 这不是"你太快了"，是"同一个操作正在进行"。
       */
      reply.header('Retry-After', String(idemOutcome.retryAfterSeconds));
      reply.code(409).send(errorBody(
        ERROR_CODES.INVALID_REQUEST,
        'a request with this Idempotency-Key is still in progress',
        opts.traceId,
      ));
      return { handled: reply };
    }

    if (idemOutcome.kind === 'key_reused') {
      /**
       * 同键不同 body：不能返回首次结果 ——
       * 那会让调用方以为新请求成功了，而它从未发出。
       */
      reply.code(422).send(errorBody(ERROR_CODES.INVALID_REQUEST, idemOutcome.message, opts.traceId));
      return { handled: reply };
    }
  }

  return { clientKeyPk, idemOutcome };
}

/**
 * 把"请求被拒"的日志字段补齐（idempotencyKey 只在幂等路径上才有）。
 *
 * 单独一个函数是为了让两个入口的行为一致 ——
 * 之前重放路径记了幂等键、普通拒绝没记，对账时会漏掉首次请求。
 */
export function idempotencyKeyOf(req: FastifyRequest): string | null {
  const raw = req.headers['idempotency-key'];
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
}
