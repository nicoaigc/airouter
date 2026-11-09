/**
 * SSE 写出封装（FR-07 / FR-09）。
 *
 * 这个封装存在的唯一理由，是把「响应已开始」这个不可逆时刻管起来。
 *
 * 核心问题：HTTP 响应一旦写出第一个字节，状态码就固定了，
 * 此时上游失败也无法改成 503，更无法 fallback 到下一个候选。
 * FR-09 要求的「首 chunk 探测」就是在解决这件事 ——
 * 在承诺响应之前先把上游的第一个 chunk 拿到手，拿到了才算真的成功。
 *
 * 因此本文件强制调用方走这个顺序：
 *   createSseWriter() → 拿到 writer 但不写任何东西
 *   probe 上游首 chunk → 成功才 writer.start()（此时才真正响应头）
 *   失败 → 什么都不写，正常返回 503，还能 fallback
 *
 * 如果允许"先 start 再探测"，就会出现"已经开始返回 200，然后一个 chunk 都没有"
 * 的空流 —— 客户端会一直挂着等，直到超时。这正是旧系统 RK-11 的坑。
 */
import type { FastifyReply } from 'fastify';

export type TerminalStatus = 'ok' | 'client_aborted' | 'upstream_error';

export interface SseWriter {
  /** 是否已开始响应（一旦 true，状态码与头已固定，不可再改） */
  readonly started: boolean;
  /**
   * 提交响应头。调用后 started = true，不能再失败降级。
   * 必须在上游首 chunk 已确认拿到之后调用。
   */
  start(): void;
  /** 写一个 SSE 事件。data 会被 JSON.stringify（调用方传对象） */
  event(data: unknown): void;
  /**
   * 原样写一段已经是 JSON 文本的 data。
   *
   * 上游 SSE 里的 data 本身就是 JSON 字符串，若走 event() 会被再
   * stringify 一次、变成带转义的字符串字面量，客户端解析必然失败。
   * 这个方法的存在就是为了避免那个错误。
   */
  raw(jsonText: string, eventName?: string): void;
  /** 写注释行（`:` 开头），用于保活，不会被客户端当作事件 */
  comment(text: string): void;
  /** 写 `[DONE]` 并结束。幂等：重复调用只有第一次生效。 */
  done(): void;
  /** 异常结束（写 error 事件后关闭），供客户端区分"正常结束"与"中途断了" */
  fail(payload: unknown): void;
  /** 终态。有且仅有一次。 */
  readonly terminalStatus: TerminalStatus | null;
  chunkCount(): number;
}

export interface SseWriterOptions {
  reply: FastifyReply;
  traceId: string;
  /**
   * 首个**可交付内容**到达的时间，由调用方在「预读完成、决定提交」时传入。
   *
   * 为什么由调用方传而不是 writer 自己记：writer.start() 现在发生在预读
   * 之后，若在这里取 now()，`first_chunk_at` 就变成"提交时间"而不是
   * "上游首个内容到达时间"，NFR 的时延指标会失真。
   *
   * 旧实现根本没写这个字段（onFirstChunk 是空实现），导致日志里
   * `first_chunk_at` 恒为 null，排查时无法区分"首块前失败"与"首块后失败"。
   */
  firstChunkAt?: Date | null;
  /** 首个 chunk 到达时回调（保留给需要额外副作用的调用方） */
  onFirstChunk?: () => void;
  /** 终态回调（用于写日志、累加计数）。只会被调用一次。 */
  onTerminal: (state: { status: TerminalStatus; chunks: number; started: boolean }) => void;
  /**
   * 是否在结束时写 `data: [DONE]`。默认 true（OpenAI 协议要求）。
   *
   * Anthropic 协议**必须设 false**：它的流结束信号是 `message_stop` 事件，
   * 没有 `[DONE]` 这个概念。多写一个 `data: [DONE]` 会让官方 SDK
   * 把它当成未知事件 —— 有的版本直接抛解析错误，
   * 有的静默忽略但会在日志里刷警告。
   */
  emitDone?: boolean;
}

/**
 * 建立 writer。此函数**不写任何字节** —— 这是刻意的。
 *
 * 调用方必须先拿上游首 chunk，再 start()。这个两段式是防"空流"的关键，
 * 若合并成一步（建即写头），FR-09 就无从实现。
 */
export function createSseWriter(opts: SseWriterOptions): SseWriter {
  let started = false;
  let finished = false;
  let chunks = 0;
  let terminal: TerminalStatus | null = null;
  let firstChunkSeen = false;

  const settle = (status: TerminalStatus): void => {
    if (terminal !== null) return;
    terminal = status;
    opts.onTerminal({ status, chunks, started });
  };

  const writer: SseWriter = {
    get started() {
      return started;
    },
    get terminalStatus() {
      return terminal;
    },

    start() {
      if (started || finished) return;
      started = true;
      const raw = opts.reply.raw;
      /**
       * 必须显式写头。用 reply.raw 而不是 reply.send 是因为要流式：
       * Fastify 的 reply.send 会缓冲整个响应体。
       *
       * 头部三项缺一不可：
       *  - content-type: text/event-stream（客户端据此按 SSE 解析）
       *  - cache-control: no-cache（中间层不得缓存流）
       *  - x-accel-buffering: no（nginx 默认缓冲，会毁掉流式的实时性；
       *    虽然当前不经 nginx，但使用者很可能放到反向代理后面）
       */
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-trace-id': opts.traceId,
      });
      // 头写完立刻刷一次：否则部分运行时会攒到有足够数据才发，
      // 客户端看到的是"连上了但很久没有响应"
      raw.flushHeaders?.();

      /**
       * 客户端可能在任何时刻断开；没有这个监听，连接会一直挂着。
       *
       * 断开的语义要分清，否则会污染成功率统计：
       *  - **还没写头就断**：客户端在我们拿到上游首 chunk 之前就取消了
       *    （典型是用户点"停止"、或前端超时重发）。此时**一个字节都没发出去**，
       *    把它算成 `client_aborted` 会让"成功率"看起来变差，但那根本不是
       *    我们或上游的问题 —— 用 `upstream_error` 更错，会误伤熔断。
       *    这里仍归为 `client_aborted`，但由记录侧按 `started=false` 区分，
       *    不计入成功率分母（见 chat-routes 的日志写入）。
       *  - **已写头后断**：正常的"用户中途停止"，同样归 `client_aborted`。
       *
       * 关键点：两条路径都是 `client_aborted`，**绝不能记成上游失败**，
       * 否则用户每按一次"停止"就会给上游扣一次分、甚至误触熔断。
       */
      raw.on('close', () => {
        if (finished) return;
        finished = true;
        settle('client_aborted');
      });
    },

    event(data: unknown) {
      if (!started || finished) return;
      if (!firstChunkSeen) {
        firstChunkSeen = true;
        opts.onFirstChunk?.();
      }
      chunks += 1;
      opts.reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    },

    raw(jsonText: string, eventName?: string) {
      if (!started || finished) return;
      if (!firstChunkSeen) {
        firstChunkSeen = true;
        opts.onFirstChunk?.();
      }
      chunks += 1;
      /**
       * `event:` 行是可选的，只有 Anthropic 协议需要。
       *
       * 为什么必须支持它：Anthropic 的 SSE 事件类型放在 `event:` 行，
       * 客户端（官方 SDK）按事件名分发；只给 `data:` 里的 `type` 字段
       * 时，有些客户端版本会把它当 `message` 类型而无法识别
       * `content_block_delta`。OpenAI 协议则不看 `event:`，
       * 所以默认不写 —— 多写一行会让部分严格解析器报未知事件。
       */
      if (eventName !== undefined) {
        opts.reply.raw.write(`event: ${eventName}\n`);
      }
      // data 后必须跟两个换行：一个结束 data 行，一个结束事件
      opts.reply.raw.write(`data: ${jsonText}\n\n`);
    },

    comment(text: string) {
      if (!started || finished) return;
      // SSE 注释行不会触发客户端事件，用来防中间层空闲超时断连
      opts.reply.raw.write(`: ${text}\n\n`);
    },

    done() {
      if (finished) return;
      finished = true;
      /**
       * `[DONE]` 只写一次（FR-07 验收：末尾 [DONE] 只出现一次）。
       * 用 finished 闸门保证幂等 —— 重复调用不会写出第二个。
       */
      if (started) {
        // Anthropic 协议靠最后的 message_stop 事件收尾，不发 [DONE]
        if (opts.emitDone !== false) {
          opts.reply.raw.write('data: [DONE]\n\n');
        }
        opts.reply.raw.end();
      }
      settle('ok');
    },

    fail(payload: unknown) {
      if (finished) return;
      finished = true;
      if (started) {
        // 已经承诺了 200，只能以事件形式告知失败，不能改状态码
        opts.reply.raw.write(`data: ${JSON.stringify({ error: payload })}\n\n`);
        opts.reply.raw.end();
      }
      settle('upstream_error');
    },

    chunkCount() {
      return chunks;
    },
  };

  return writer;
}

/**
 * 解析上游 SSE 流，逐个产出事件 data（已去掉 `data: ` 前缀与空行）。
 *
 * 为什么自己解析而不引第三方：SSE 的解析规则很短（按行、以 `data:` 开头、
 * 空行分隔事件），而第三方库对"多行 data"、"注释行"这些边界的处理各不相同，
 * 一旦行为不同就会变成难查的兼容性问题。自己写反而可控。
 */
export async function* parseSseStream(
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

      /**
       * 按空行切事件。注意要保留最后一个不完整的片段到下一轮 ——
       * 一个 TCP 包可能正好切断在事件中间，丢掉它就是丢掉一个 chunk。
       */
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';

      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (line.startsWith('data:')) {
            const data = line.slice(5).trimStart();
            if (data) yield data;
          }
          // 注释行（: 开头）与其它字段（event: / id:）当前不需要，跳过
        }
      }
    }
    // 收尾：最后可能还有一段没有以空行结尾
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
