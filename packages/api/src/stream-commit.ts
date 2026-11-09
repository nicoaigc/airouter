/**
 * 流式「预读提交点」判定（agent 场景的关键）。
 *
 * ── 要解决的问题 ──
 * 用户反馈「经常出现 502 导致 agent 做事做一半」。机制是：
 * 旧实现只要拿到上游**第一个** chunk 就 `writer.start()` 写头，
 * 状态码从此钉死 200。此后上游中途断流，网关只能发一个 error 事件，
 * 客户端已经收到的半截 tool_call 无法回收 —— agent 于是"做了一半"。
 *
 * ── 改法 ──
 * 把「提交响应」的时间点往后推：**先缓冲若干个 chunk，直到确认流已经
 * 真的在稳定输出，再一次性写出去**。预读窗口内断流 → 换下一个候选重来，
 * 客户端完全无感（一个字节都没发过，还能正常返回 503 或直接成功）。
 *
 * ── 为什么不能"一直缓冲到底" ──
 * 那就不是流式了，首字延迟会等于整条响应时长。所以必须有一个明确的
 * 提交点，本文件负责判定「到了没有」。
 *
 * ── 为什么不能只看 chunk 数 ──
 * 心跳/keepalive 块（`{"choices":null}` 之类）不含任何内容，攒够 3 个心跳
 * 不代表流是健康的。必须要求**至少一个块有实际内容**，否则一个只会发
 * 心跳的上游也能骗过提交点。
 */

/** 预读阶段的每个 chunk 的判定结果。 */
export type ChunkKind =
  /** 含实际可交付内容（正文增量 / tool_calls / Anthropic 的 content_block） */
  | 'content'
  /** 心跳、空 choices、纯 usage 块等，不含可交付内容 */
  | 'filler';

/**
 * 判定一个上游 SSE data 块是否含「可交付内容」。
 *
 * 刻意宽松地覆盖两种协议：OpenAI 的 `choices[].delta` 与
 * Anthropic 的 `content_block_delta` / `content_block_start` / `message_start`。
 * 判错方向的代价不对称：
 *  - 把 filler 当 content → 提交点提前，退化成旧行为（不够好但不至于坏）
 *  - 把 content 当 filler → 提交点延后，首字延迟变大（用户可感知的坏）
 * 所以宁可宽松。
 */
export function classifyChunk(jsonText: string): ChunkKind {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    // 非 JSON（脏数据/纯文本）—— 无法判断，按内容块处理：
    // 客户端至少能看到它，比悄悄扣在缓冲里强
    return 'content';
  }
  if (parsed === null || typeof parsed !== 'object') return 'filler';
  const obj = parsed as Record<string, unknown>;

  /* ── Anthropic：按 event type 判定 ── */
  const type = typeof obj.type === 'string' ? obj.type : '';
  if (type === 'content_block_delta' || type === 'content_block_start') return 'content';
  if (type === 'ping' || type === 'message_delta' || type === 'message_stop') return 'filler';

  /* ── OpenAI：看 choices[].delta ── */
  const choices = obj.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    // 无 choices：可能是纯 usage 块（include_usage 模式）或心跳
    return 'filler';
  }
  for (const c of choices) {
    if (c === null || typeof c !== 'object') continue;
    const choice = c as Record<string, unknown>;
    const delta = choice.delta;
    // finish_reason 单独出现时不带内容，但它意味着"这条要收尾了"，
    // 必须当内容立刻送出去 —— 否则客户端等不到结束信号
    if (choice.finish_reason) return 'content';
    if (delta === null || typeof delta !== 'object') continue;
    const d = delta as Record<string, unknown>;
    if (typeof d.content === 'string' && d.content.length > 0) return 'content';
    if (typeof d.reasoning_content === 'string' && d.reasoning_content.length > 0) return 'content';
    if (Array.isArray(d.tool_calls) && d.tool_calls.length > 0) return 'content';
    if (d.function_call !== null && d.function_call !== undefined) return 'content';
    if (typeof d.role === 'string' && d.role.length > 0) return 'content';
  }
  return 'filler';
}

/**
 * 预读缓冲的提交判定。
 *
 * 返回 true 表示：**现在可以写响应头并把缓冲的 chunk 一次性发出去了**。
 *
 * 规则（按优先级）：
 *  1. 见到 `[DONE]` → 提交（整条流已经结束，再等没有意义）
 *  2. 出现过至少 1 个 content 块，且缓冲达到 `minChunks` → 提交
 *  3. 出现过 content 块，且缓冲字节数达到 `minBytes` → 提交
 *     （长文本场景块数少但体积大，只看块数会等到超时）
 *  4. 预读字节超过 `maxBufferBytes` → 强制提交
 *     （防止上游狂发心跳把内存撑爆；这也是"不能无限缓冲"的兜底）
 */
export interface CommitDecisionInput {
  /** 已缓冲的 chunk 数 */
  buffered: number;
  /** 已缓冲的总字节数 */
  bytes: number;
  /** 是否已见到可交付内容 */
  sawContent: boolean;
  /** 是否见到 [DONE] */
  sawDone: boolean;
}

export interface CommitPolicy {
  minChunks: number;
  minBytes: number;
  maxBufferBytes: number;
}

/**
 * 默认策略。
 *
 * `minChunks: 2` / `minBytes: 256` 是一组刻意的折中：
 *  - 只等 1 个块 → 退化成旧行为（断在第二个块就报错）
 *  - 等 3 个块以上 → 首字延迟明显（agent 场景用户能感觉到卡顿）
 * 实测 `deepseek-v4.1-flash` 的正文增量块通常 1~3 KB，
 * 所以 256 字节这个门槛在只发了一个"短块"时不会过早提交。
 */
export const DEFAULT_COMMIT_POLICY: CommitPolicy = {
  minChunks: 2,
  minBytes: 256,
  maxBufferBytes: 512 * 1024,
};

export function shouldCommitBuffered(
  input: CommitDecisionInput,
  policy: CommitPolicy = DEFAULT_COMMIT_POLICY,
): boolean {
  if (input.sawDone) return true;
  if (input.buffered === 0) return false;
  if (!input.sawContent) {
    // 一个内容块都没有：只有两种正当理由提交 —— 缓冲已经过大，
    // 或者流已经结束（由 sawDone 分支处理）。否则继续等。
    return input.bytes >= policy.maxBufferBytes;
  }
  return input.buffered >= policy.minChunks || input.bytes >= policy.minBytes;
}

/* ── 预读执行器 ───────────────────────────────────────────── */

/** 预读结果。用判别联合而不是可选字段，强制调用方处理每种结局。 */
export type PrefetchResult =
  | {
      kind: 'committed';
      /** 按顺序待写出的 chunk（原样上游 JSON 文本） */
      buffered: string[];
      /** 预读阶段已看到合法结束信号（无需再去读 rest） */
      sawDone: boolean;
      /** 生成器已耗尽（有内容但没发 [DONE]，上游不规范） */
      streamEnded: boolean;
      /** 剩余部分，供提交后继续读取 */
      rest: AsyncGenerator<string, void, unknown>;
    }
  | {
      kind: 'broke';
      /** 脱敏后的断流原因 */
      reason: string;
      /** 已经缓冲的内容（调用方丢弃即可，因为一个字节都没发出去） */
      buffered: string[];
    }
  | {
      kind: 'empty';
      /** 没有任何内容块 —— 上游"能连上但不干活" */
      fillerChunks: number;
      sawDone: boolean;
    };

/**
 * 预读上游流，直到「可以安全提交响应」为止。
 *
 * 这是把「agent 做事做一半」问题解决掉的核心：**在提交之前，任何失败都
 * 还能换候选重来**。提交之后就只能如实报错（流式的固有限制）。
 *
 * 三种结局都要显式处理，不能靠"没抛异常就算成功"：
 *  - `committed`：流已确认健康，把缓冲一次性写出去
 *  - `broke`：预读窗口内断流 → **换候选**
 *  - `empty`：只有心跳、没有内容 → **换候选**（对 agent 等于失败）
 *
 * 关于 `streamEnded` 与 `sawDone` 的区别（很容易写错）：
 * `sawDone` 是「收到了合法的 `[DONE]`」，`streamEnded` 是「生成器耗尽」。
 * 后者既可能是正常收尾，也可能是上游发了几句心跳就关连接。
 * 若把两者混为一谈，「只有心跳 → 连接关闭」就会被判成正常提交，
 * 客户端拿到一条空流 —— 这正是本模块要防的失败模式。
 */
export async function prefetchUntilCommittable(
  firstChunk: string,
  rest: AsyncGenerator<string, void, unknown>,
  opts: {
    policy?: CommitPolicy;
    /** 脱敏函数，由调用方注入（api 包的 redactText） */
    redact: (s: string) => string;
  },
): Promise<PrefetchResult> {
  const policy = opts.policy ?? DEFAULT_COMMIT_POLICY;
  const buffered: string[] = [firstChunk];
  let bytes = firstChunk.length;
  let sawContent = classifyChunk(firstChunk) === 'content';
  let sawDone = false;
  let streamEnded = false;

  try {
    while (!shouldCommitBuffered({ buffered: buffered.length, bytes, sawContent, sawDone }, policy)) {
      const next = await rest.next();
      if (next.done) {
        streamEnded = true;
        break;
      }
      const data = next.value;
      if (data === '[DONE]') {
        sawDone = true;
        break;
      }
      buffered.push(data);
      bytes += data.length;
      if (classifyChunk(data) === 'content') sawContent = true;
    }
  } catch (err) {
    return {
      kind: 'broke',
      reason: opts.redact((err as Error).message ?? String(err)).slice(0, 200),
      buffered,
    };
  }

  if (!sawContent) {
    // 即使上游发了 [DONE]，只要全程没有内容，它就是空的
    return { kind: 'empty', fillerChunks: buffered.length, sawDone };
  }

  return { kind: 'committed', buffered, sawDone, streamEnded, rest };
}
