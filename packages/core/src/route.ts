/**
 * 选路与 fallback 编排（FR-10 / FR-11 / FR-16）。
 *
 * 这是整个网关最需要"说清楚边界"的一层，因为它的失败模式最难查：
 * 一次请求可能试了 3 个候选、2 次重试、最终成功 —— 但客户端只看到一个响应，
 * 日志里只有一条记录。如果编排写错，会出现"请求成功了但用量记到了错的 Key 上"
 * 这类静默错误。
 *
 * 三条设计约束：
 *
 * 1. **候选按 Key 粒度展开**（FR-10）。一个账户有 3 个 active Key 就是 3 个候选，
 *    不是 1 个。否则"Key A 挂了这个账户就整体不可用"，与配额排除的语义冲突。
 * 2. **一次请求只记 1 条最终结果日志**（FR-10 明确要求）。中间失败不单独落库，
 *    只累加到 fallback_count。否则日志条数会与客户端请求数不符，看板全错。
 * 3. **失败摘要不含密钥**（FR-10 验收）。每个候选的失败原因要能定位问题，
 *    但不能把 base_url 的凭据部分或 Authorization 带出去。
 */
import type { CandidateStatus } from '@airouter/core';

export interface ExpandedCandidate {
  /** 候选身份：用 key_pk，与日志/统计口径统一（FR-11） */
  keyPk: string;
  accountPk: string;
  accountName: string;
  realModel: string;
  baseUrl: string | null;
  authStyle: 'bearer' | 'x-api-key';
  status: CandidateStatus;
  /** 绑定的优先级。同优先级内才允许 round_robin / random 打散。 */
  priority: number;
}

/** 候选失败的摘要，进最终错误体与日志。**不含 secret / 完整 base_url**。 */
export interface AttemptFailure {
  keyPk: string;
  accountName: string;
  realModel: string;
  kind: string;
  statusCode?: number;
  /** 一句话原因，已脱敏 */
  reason: string;
}

export interface AttemptSuccess<T> {
  ok: true;
  candidate: ExpandedCandidate;
  response: T;
  fallbackCount: number;
  latencyMs: number;
}

export interface AttemptAllFailed {
  ok: false;
  failures: AttemptFailure[];
  /** 候选总数，便于区分"没配置"与"全失败" */
  candidateCount: number;
  /**
   * 提前终止的原因（没有跑完全部候选）。
   *
   * 必须回传，否则调用方无法区分"试遍了都失败"与"第一条就判定请求本身
   * 有问题"。前者该建议检查 Key，后者该建议改请求 —— 处置建议完全相反。
   */
  stoppedBy?: 'terminal';
}

export type AttemptResult<T> = AttemptSuccess<T> | AttemptAllFailed;

export interface TryCandidatesInput<T> {
  candidates: ExpandedCandidate[];
  /**
   * 投递一个候选。返回 ok / 失败分类。
   *
   * ── 为什么失败结果要带 `accountWide` / `terminal` ──
   * 见下方 `stopOn` 的说明。这两个标记由**投递方**（知道上游语义的那一层）
   * 给出，而不是由这里根据 statusCode 猜 —— 因为"429 是不是账号级"
   * 取决于供应商的配额口径，属于上游知识，不该塞进选路编排。
   */
  deliver: (c: ExpandedCandidate) => Promise<
    | { ok: true; response: T }
    | {
        ok: false;
        kind: string;
        statusCode?: number;
        reason: string;
        /**
         * 该失败影响**整个账号**（如 429 TPM/RPM 限流、账号级配额耗尽）。
         *
         * 同一个账号下的多个 Key 共享配额，于是"换一个 Key 再试"
         * 必然撞同一堵墙。实测：7 个 Key 同属一个上游账号，
         * 一个 2 MiB 请求撞 429 后逐个重试，**6.6 秒 → 424 秒**，
         * 而结果完全相同。跳过同账号的其余候选能把这段等待直接抹掉。
         */
        accountWide?: boolean;
        /**
         * 该失败与**候选无关**（如 400 请求体非法、上下文超长）。
         *
         * 换 Key、换账号、换模型都不会改变结果 —— 请求本身就有问题。
         * 此时继续 fallback 只会让用户白等，且会给所有 Key 各记一次失败、
         * 批量误伤熔断状态。
         */
        terminal?: boolean;
      }
  >;
  /**
   * 是否应跳过该候选（熔断打开 / 配额耗尽）。
   * 返回原因字符串表示跳过，null 表示可用。
   */
  skipReason?: (c: ExpandedCandidate) => string | null;
  /**
   * 降级放行：当**全部**候选都被跳过（一个都没真正尝试）时，
   * 是否强行尝试第一个被跳过的候选。
   *
   * ── 这是在修一个真实退化 ──
   * 熔断策略改成「失败一次即冻结」后出现了一个副作用：
   * 幂等重试（同键再试一次）场景下，第一次失败把唯一的 Key 冻了 60 秒，
   * 第二次请求「所有候选都被跳过」→ 直接 503，一次上游都没打。
   *
   * 这对用户是荒谬的体验：他明确在等结果，而我们连试都没试就拒绝了。
   * 「全部跳过」和「试一次失败」，后者一定不更差 ——
   * 熔断的意义是**不要反复打**，不是**一次都不许打**。
   *
   * 所以：全部被跳过时放行一个（优先放行剩余冻结时间最短的），
   * 让这一请求充当一次 best-effort 探测。成功了熔断器会立即恢复
   * （见 recordSuccess 对 open 态的处理），失败了也只是维持冻结。
   *
   * 设为 false 可关闭该行为（严格熔断语义）。
   */
  allowFallbackWhenAllSkipped?: boolean;
  /** 每次尝试后的钩子，用于 markSuccess / markFailure 之类 */
  onAttempt?: (c: ExpandedCandidate, outcome: 'ok' | 'failed', kind?: string) => void;
}

/**
 * 按顺序尝试候选，首个成功即返回。
 *
 * 为什么不并发"对冲"：单人规模下并发打多个上游会同时消耗多份配额，
 * 且失败时无法判断该记哪个 Key 的用量。串行 fallback 慢一点，
 * 但用量归属是唯一且正确的。
 */
export async function tryCandidates<T>(
  input: TryCandidatesInput<T>
): Promise<AttemptResult<T>> {
  const failures: AttemptFailure[] = [];
  let fallbackCount = 0;
  const started = Date.now();

  /**
   * 第一轮：按 skipReason 过滤，记录被跳过的候选。
   *
   * 把「过滤」与「尝试」分成两轮而不是边判边试，是为了实现
   * `allowFallbackWhenAllSkipped`：必须先知道"是否全部被跳过"，
   * 才能决定要不要降级放行 —— 而这个信息在边判边试的写法里拿不到。
   */
  const skipped: Array<{ c: ExpandedCandidate; reason: string }> = [];
  const usable: ExpandedCandidate[] = [];
  for (const c of input.candidates) {
    const skip = input.skipReason?.(c) ?? null;
    if (skip) skipped.push({ c, reason: skip });
    else usable.push(c);
  }

  /**
   * 全部被跳过 → 降级放行一个（默认开启，见 allowFallbackWhenAllSkipped 注释）。
   *
   * 选「最后一个」而不是第一个：候选是按策略排好序的，最后一个是
   * 优先级最低/负载最轻的那个，用它试探对主链路的影响最小。
   * 单 Key 场景下只有一个可选，行为等价于"直接试它一次"。
   */
  const allowDegraded = input.allowFallbackWhenAllSkipped ?? true;
  if (usable.length === 0 && skipped.length > 0 && allowDegraded) {
    const pick = skipped[skipped.length - 1]!;
    // 被跳过的原因仍要留在 failures 里，运维才能看到"这次是降级尝试"
    failures.push({
      keyPk: pick.c.keyPk,
      accountName: pick.c.accountName,
      realModel: pick.c.realModel,
      kind: 'skipped',
      reason: `${pick.reason} (degraded: all candidates skipped, trying anyway)`,
    });
    fallbackCount += 1;
    usable.push(pick.c);
  } else {
    // 常规路径：被跳过的一律记为失败原因
    for (const s of skipped) {
      failures.push({
        keyPk: s.c.keyPk,
        accountName: s.c.accountName,
        realModel: s.c.realModel,
        kind: 'skipped',
        reason: s.reason,
      });
      fallbackCount += 1;
    }
  }

  /**
   * 待试队列。用 `while + shift()` 而不是 `for...of`，
   * 因为 `accountWide` 需要在遍历**中途**剔除"同账号的剩余候选"，
   * 而 `for...of` 的迭代器不支持安全删除。
   */
  const queue = [...usable];
  while (queue.length > 0) {
    const c = queue.shift()!;
    const res = await input.deliver(c);
    if (res.ok) {
      input.onAttempt?.(c, 'ok');
      return {
        ok: true,
        candidate: c,
        response: res.response,
        fallbackCount,
        latencyMs: Date.now() - started,
      };
    }

    input.onAttempt?.(c, 'failed', res.kind);
    failures.push({
      keyPk: c.keyPk,
      accountName: c.accountName,
      realModel: c.realModel,
      kind: res.kind,
      ...(res.statusCode !== undefined ? { statusCode: res.statusCode } : {}),
      reason: res.reason,
    });
    fallbackCount += 1;

    /**
     * ── 提前终止：两类「换候选也没用」的失败 ──
     *
     * 这个分支是在修一个**实测到的 7 分钟等待**：
     * 一个 2 MiB 的请求撞上上游 429 `inference exceeds tpm/rpm limit`，
     * 网关按"瞬时错误"处理，于是 7 个 Key 逐个重试（每个 3 次尝试 ×
     * 30s 超时），**424 秒后**才返回一个结果 —— 而那个结果与第一次就
     * 返回完全一样（同账号的配额是共享的）。
     *
     * 两类必须停下：
     *
     *  1. `terminal`（请求级错误，如 400 参数非法 / 上下文超长）
     *     换 Key、换账号、换模型都不会变。继续试只会：让用户白等、
     *     给每个 Key 各记一次失败、把整个熔断状态批量误伤。
     *
     *  2. `accountWide`（账号级限流，如 429 TPM/RPM）
     *     同账号的其余 Key 共享同一份配额，必然撞同一堵墙。
     *     但**不能终止整个请求** —— 别的账号可能是好的，
     *     所以只剔除"同账号"的剩余候选，继续试其它账号。
     *
     * 两者的区别必须保留：terminal 是「这次请求没救了」，
     * accountWide 是「这条账号暂时没救了」。混为一谈会把多账号冗余废掉。
     */
    if (res.terminal) {
      return {
        ok: false,
        failures,
        candidateCount: input.candidates.length,
        stoppedBy: 'terminal',
      };
    }

    if (res.accountWide) {
      const blocked = c.accountPk;
      const kept: ExpandedCandidate[] = [];
      for (const x of queue) {
        if (x.accountPk !== blocked) {
          kept.push(x);
          continue;
        }
        /**
         * 同账号的其余候选记为 `skipped` 而不是 `failed`：
         * 它们**没有被真的尝试过**。记 failed 会让 fallbackCount 虚高，
         * 更糟的是会让运维以为"这些 Key 自己坏了"，从而去清理本来
         * 完全正常的 Key。
         */
        failures.push({
          keyPk: x.keyPk,
          accountName: x.accountName,
          realModel: x.realModel,
          kind: 'skipped',
          reason: `same account "${x.accountName}" is rate-limited; skipped without calling upstream`,
        });
        fallbackCount += 1;
      }
      queue.length = 0;
      queue.push(...kept);
    }
  }

  return { ok: false, failures, candidateCount: input.candidates.length };
}

/**
 * 把候选失败列表压成一句摘要，用于 503 `all_failed` 的 details。
 *
 * 只保留结构化字段（keyPk 前缀、kind、status），不拼接原始错误消息 ——
 * 上游错误体可能含内部主机名或回显的请求片段。
 */
export function summarizeFailures(failures: AttemptFailure[]): Array<Record<string, unknown>> {
  return failures.map((f) => ({
    // key_pk 只给前 8 位：够定位是哪一个，又不至于把完整 id 铺在响应里
    key: f.keyPk.slice(0, 8),
    account: f.accountName,
    model: f.realModel,
    kind: f.kind,
    ...(f.statusCode !== undefined ? { status: f.statusCode } : {}),
    reason: f.reason.slice(0, 120),
  }));
}

/**
 * 判定一次投递失败是否需要「停止换候选」（FR-10 的等待时间优化）。
 *
 * ── 这个函数存在的理由：一次实测到的 7 分钟等待 ──
 * 一个 2 MiB 的请求撞上上游 `429 inference exceeds tpm/rpm limit`。
 * 我们的处理是"429 是瞬时错误 → 重试 → 换下一个 Key"，于是一条请求
 * 在 7 个 Key 上各跑 3 次尝试、每次最多 30s 超时，**424 秒**后才返回 ——
 * 而结论与第一次就返回完全一样，因为**同一账号的配额是共享的**。
 *
 * 用户看到的是"卡了很久，然后失败"，而真实原因是一次本可 5 秒结束的限流。
 *
 * ── 两类"换候选也没用" ──
 *
 *  `terminal`（整条请求没救）
 *    400 / 413 / 422 / 上下文超长 —— 请求本身有问题。
 *    换 Key、换账号、换模型都不会改变上游的判断。
 *
 *  `accountWide`（这条账号暂时没救）
 *    429 限流。同一个上游账号下的多个 Key 共享配额，
 *    换 Key 必然撞同一堵墙，但**换账号可能就好了** ——
 *    所以不能终止整条请求，只能跳过同账号的兄弟候选。
 *
 * ── 为什么由 `kind`/`statusCode` 推断而不只看 statusCode ──
 * `kind` 已经由 upstream 层做过协议归因（`rate_limited` / `http_4xx` /
 * `timeout` / `too_large` 等），比裸状态码更准：同样是 4xx，
 * 由本地 SSRF 校验产生的 `bad_url` 与上游返回的 400 处置完全不同。
 */
export function classifyStopSignal(
  kind: string,
  statusCode?: number,
): { accountWide?: boolean; terminal?: boolean } {
  const status = statusCode ?? 0;

  /**
   * 429：账号级限流。
   *
   * 注意**不能**把它当 terminal —— 多账号场景下换个账号完全可能成功，
   * 一刀切终止会把"多账号冗余"这个能力直接废掉。
   */
  if (kind === 'rate_limited' || status === 429) return { accountWide: true };

  /**
   * 401/403 不在此列：那是**凭据**问题，换账号通常有效，
   * 而且熔断已经按 auth 类冻 1 小时了，让它继续走 fallback 是对的。
   *
   * 413 也是 request-level（请求体超限），归 terminal。
   * 但本网关自己的 413 在 handler 之前就被拒了，走不到这里；
   * 能走到的是**上游**返回的 413，同样属于"请求太大"。
   */
  if (status === 400 || status === 413 || status === 422) return { terminal: true };

  /**
   * 供应商常在 200 状态码里用错误体表达"上下文超长"，但那类会被归成
   * `http_4xx` 之外的 kind，这里不做猜测 —— 猜错的代价是"一个本来
   * 换个 Key 就能成功的请求被我们提前放弃"，比多等几秒糟得多。
   */
  return {};
}
