/**
 * 熔断状态只读端点（运维可观测性）。
 *
 * ── 为什么必须有这个端点 ──
 * 熔断策略改成「失败一次即冻结」后，一个实际后果是：
 * 当所有 Key 都被冻住时，请求会直接 503，而**页面上完全看不出原因**。
 * 用户只看到"又断了"，运维翻日志只能看到一串 `all_failed`，
 * 无法回答"是没配 Key、配置错了、还是全被冻了、还要等多久"。
 *
 * 这个端点把「哪些 Key 被冻、连续失败几次、剩余多少秒」直接暴露出来。
 * 它是本轮策略改造的配套 —— 没有它，策略变严之后排障反而更难。
 */
import type { FastifyInstance } from 'fastify';
import { errorBody, ERROR_CODES } from '@airouter/contracts';
import type { CircuitBreaker, InflightTracker } from '@airouter/core';
import { traceIdFor } from './trace';

export function registerCircuitRoutes(
  app: FastifyInstance,
  breaker: CircuitBreaker,
  opts: {
    /**
     * 在途计数与当前策略。都允许缺省 —— 早期装配（无库分支、测试）
     * 不该因为拿不到这两个而注册不了一个只读端点。
     */
    inflight?: InflightTracker;
    strategy?: string;
  } = {},
): void {
  const P = '/api/v1/admin';

  /**
   * 列出处于 open / half_open 的熔断条目。
   *
   * 返回的 `key` 形如 `keyPk::model`，是内部标识；额外拆出 `keyPk`
   * 与 `model` 两个字段，前端才能按 Key 名展示（而不是让人对着 UUID）。
   *
   * `retryAfterSeconds` 用秒而不是毫秒：这是给人看的，
   * 而且前端要直接显示"约 42 秒后可重试"。
   */
  app.get(`${P}/circuits`, async () => {
    const open = breaker.listOpen();
    /**
     * 按剩余时间升序：最快能恢复的排前面。
     *
     * 这个排序有实际意义 —— 用户看到「最上面这条 5 秒后就恢复」，
     * 就知道不用改配置、等一下就行；而按 UUID 排序只会让人更困惑。
     */
    open.sort((a, b) => a.retryAfterMs - b.retryAfterMs);

    return {
      data: open.map((o) => {
        const sep = o.key.indexOf('::');
        const keyPk = sep >= 0 ? o.key.slice(0, sep) : o.key;
        const model = sep >= 0 ? o.key.slice(sep + 2) : '';
        return {
          keyPk,
          model,
          status: o.status,
          consecutiveFailures: o.failures,
          retryAfterSeconds: Math.ceil(o.retryAfterMs / 1000),
        };
      }),
      /** 处于冻结或半开的候选总数，便于前端做"有 N 个候选暂不可用"提示 */
      total: open.length,
    };
  });

  /**
   * 在途请求视图（least_conn 的可观测面）。
   *
   * ── 为什么它与 /circuits 分开而不是合并 ──
   * 两者回答的是不同问题：
   *  - `/circuits`：**哪些 Key 坏了、还要等多久**（故障视角）
   *  - `/inflight`：**哪些 Key 正忙、压着几条**（负载视角）
   * 把它们塞进同一个响应会让人以为"没在 circuits 里的就是空闲的" ——
   * 而一个健康但压着 5 条长流的 Key 恰恰不在 circuits 里。
   *
   * 同时回显当前策略：这是本端点的实际价值所在。
   * `least_conn` 配了但没生效（没传 inflight）时，这里的策略字段与
   * 在途数据会自相矛盾 —— 一眼就能看出问题，而不是靠观察请求分布去猜。
   */
  app.get(`${P}/inflight`, async () => {
    const entries = opts.inflight?.snapshot() ?? [];
    return {
      strategy: opts.strategy ?? 'priority',
      /**
       * 是否真的具备 least_conn 的度量能力。
       *
       * `false` 时 least_conn 会退化为稳定序（按 keyPk），
       * 必须如实告诉使用者 —— 否则"策略=least_conn 但实际没均衡"
       * 会变成又一个只能靠猜的静默失效。
       */
      measurable: opts.inflight !== undefined,
      data: entries,
      total: entries.reduce((s, e) => s + e.inflight, 0),
    };
  });

  /**
   * 手动重置熔断（单个或全部）。
   *
   * 存在的理由：策略改成按类型冻结后，auth 类会冻 1 小时。
   * 用户改好 Key 之后不应该等一小时 —— 需要能立刻解冻重试。
   * 这不是"绕过保护"，而是"人工确认问题已修复"的正常操作。
   */
  app.post<{ Body: { keyPk?: string; model?: string } | undefined }>(
    `${P}/circuits/reset`,
    async (req, reply) => {
      const body = req.body ?? {};
      /**
       * 三档语义：
       *  - 都不传：清空全部（"全部重置"）
       *  - 只传 keyPk：清该 Key 的所有 model
       *  - 两个都传：只清那一个
       */
      if (body.keyPk !== undefined && typeof body.keyPk !== 'string') {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '`keyPk` must be a string when provided',
          traceIdFor(req),
        ));
      }
      if (body.model !== undefined && typeof body.model !== 'string') {
        return reply.code(400).send(errorBody(
          ERROR_CODES.INVALID_REQUEST,
          '`model` must be a string when provided',
          traceIdFor(req),
        ));
      }

      breaker.reset(body.keyPk, body.model);
      return { reset: true, remaining: breaker.listOpen().length };
    },
  );
}
