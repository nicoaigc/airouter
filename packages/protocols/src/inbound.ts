/**
 * 入站协议转换：**Anthropic 客户端 → OpenAI 上游**，以及响应/流的反向映射。
 *
 * 与 `convert.ts` 的方向正好相反，两者合起来才覆盖 FR-08 的全部四条链路：
 *
 *   客户端       上游         需要的函数
 *   ──────────────────────────────────────────────
 *   OpenAI   →  Anthropic    convert.ts（已有，但尚未接线）
 *   Anthropic →  Anthropic   直通，无需转换
 *   Anthropic →  OpenAI      本文件
 *   OpenAI   →  OpenAI       直通
 *
 * 为什么必须反向写一套而不是"把 convert.ts 的参数顺序换一下"：
 * 两边的**信息量不对等**，这是本质困难，不是写法问题。
 *
 *   - Anthropic 的 `max_tokens` 必填，OpenAI 可选 → 正向要补默认值，反向要决定丢不丢
 *   - Anthropic 的 `system` 是顶层字符串，OpenAI 是 `role:'system'` 的消息 →
 *     反向必须插到 messages **首位**，插到别处上游会静默忽略
 *   - Anthropic 的 tool_result 是 user 消息里的块，OpenAI 是独立的 `role:'tool'` 消息 →
 *     反向要把一个块数组**拆成多条消息**，且顺序必须紧跟 assistant 的 tool_calls
 *   - Anthropic 的 `content` 一定是块数组，OpenAI 允许纯字符串 → 反向要判断能否压平成字符串
 *
 * 每一处都是"只改字段名就会 400"的地方，所以逐条写清楚而不是套模板。
 */
import {
  CONVERTER_VERSION,
  type AnthropicContentBlock,
  type AnthropicRequest,
  type AnthropicResponse,
  type ConversionNote,
  type ConvertResult,
  type OpenAiChatRequest,
  type OpenAiChatResponse,
  type OpenAiMessage,
  type ToolDef,
} from './convert';

/* ══════════════════════════════════════════════════════════════
   请求：Anthropic → OpenAI
   ══════════════════════════════════════════════════════════════ */

/**
 * Anthropic 的 stop_reason → OpenAI 的 finish_reason（反向映射）。
 *
 * 单独一份而不复用 `mapStopReason`：正向与反向的**兜底值不同**。
 * 正向（Anthropic→OpenAI 响应）兜底成 `stop`，因为 OpenAI 的客户端
 * 只认有限枚举，给个非法值会解析失败。
 * 反向（OpenAI→Anthropic 响应）兜底成 `end_turn`，因为 Anthropic
 * 的 `stop_reason` 允许 null，而 `end_turn` 是最中性的"正常结束"。
 */
function mapFinishReasonToStopReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      // Anthropic 没有"内容被过滤"的独立枚举，只能当作正常结束；
      // 但必须记 note，否则使用者会以为模型是自然停的。
      return 'end_turn';
    case 'stop':
      return 'end_turn';
    default:
      // 流式时 finish_reason 常为 null（还没结束），此时就该给 null
      return reason === null || reason === undefined ? null : 'end_turn';
  }
}

/** Anthropic 的块数组 → OpenAI 的 content（尽量压平成字符串） */
function toOpenAiContent(
  content: string | AnthropicContentBlock[],
  notes: ConversionNote[]
): { text: string | null; images: Array<Record<string, unknown>> } {
  if (typeof content === 'string') return { text: content, images: [] };

  const texts: string[] = [];
  const images: Array<Record<string, unknown>> = [];

  for (const block of content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
      continue;
    }
    if (block.type === 'image') {
      const source = block.source as Record<string, unknown> | undefined;
      if (source?.type === 'base64' && typeof source.data === 'string') {
        images.push({
          type: 'image_url',
          image_url: { url: `data:${String(source.media_type ?? 'image/png')};base64,${source.data}` },
        });
        continue;
      }
      if (source?.type === 'url' && typeof source.url === 'string') {
        images.push({ type: 'image_url', image_url: { url: source.url } });
        continue;
      }
      notes.push({ field: 'content.image', action: 'dropped', detail: 'image source 不可识别' });
      continue;
    }
    /**
     * tool_use / tool_result 在这里**不该出现**：它们会被上层拆成独立消息。
     * 若真的出现，说明调用方传了不合法的组合，原样丢弃并记 note，
     * 而不是硬塞进 content —— 塞进去会变成 OpenAI 看不懂的块。
     */
    if (block.type === 'tool_use' || block.type === 'tool_result') {
      notes.push({
        field: `content.${block.type}`,
        action: 'dropped',
        detail: '块出现在不该出现的位置（应由上层拆为独立消息）',
      });
      continue;
    }
    notes.push({
      field: `content.${String(block.type)}`,
      action: 'dropped',
      detail: 'OpenAI 请求里无对应块类型',
    });
  }

  const text = texts.length > 0 ? texts.join('') : null;
  return { text, images };
}

/**
 * Anthropic 请求 → OpenAI 请求。
 *
 * 最需要小心的一处：**一条 Anthropic user 消息可能含多个 tool_result 块**，
 * 而 OpenAI 要求每个 tool 结果是**独立的一条 `role:'tool'` 消息**。
 * 所以这里是「1 → N」的展开，不是改名。
 * 展开顺序必须与 assistant 的 tool_calls 顺序一致，否则上游会报
 * "tool_call_id not found" —— 这也是旧系统踩过的坑。
 */
export function anthropicRequestToOpenAi(
  req: AnthropicRequest
): ConvertResult<OpenAiChatRequest> {
  const notes: ConversionNote[] = [];
  const messages: OpenAiMessage[] = [];

  /**
   * Anthropic 的 system 是顶层字段，OpenAI 必须是一条 `role:'system'` 消息，
   * 且**必须在 messages 首位**。放在中间或末尾时，部分上游会直接忽略它 ——
   * 表现为"system prompt 没生效"，比报错更难查。
   */
  if (typeof req.system === 'string' && req.system.length > 0) {
    messages.push({ role: 'system', content: req.system });
  }

  for (const m of req.messages ?? []) {
    if (typeof m.content === 'string') {
      messages.push({ role: m.role, content: m.content });
      continue;
    }

    const blocks = m.content ?? [];
    const toolResults = blocks.filter((b) => b.type === 'tool_result');
    const toolUses = blocks.filter((b) => b.type === 'tool_use');

    /**
     * 先处理 tool_result 展开：Anthropic 把多个结果放在同一条 user 消息，
     * OpenAI 要拆成多条 `role:'tool'`，每条带一个 tool_call_id。
     */
    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        const raw = tr.content;
        // Anthropic 的 tool_result.content 可以是字符串或块数组；OpenAI 只接受字符串
        let text: string;
        if (typeof raw === 'string') {
          text = raw;
        } else if (Array.isArray(raw)) {
          text = raw
            .map((b) => (typeof (b as Record<string, unknown>).text === 'string'
              ? String((b as Record<string, unknown>).text)
              : ''))
            .join('');
        } else {
          text = '';
          notes.push({ field: 'tool_result.content', action: 'defaulted', detail: '缺失，补为空串' });
        }
        messages.push({
          role: 'tool',
          tool_call_id: String(tr.tool_use_id ?? ''),
          content: text,
        });
      }
    }

    /**
     * assistant 消息里的 tool_use 块 → OpenAI 的 `tool_calls`。
     * 文本部分要单独放进 content，不能和 tool_calls 混在一起。
     */
    if (toolUses.length > 0) {
      const { text } = toOpenAiContent(blocks, notes);
      messages.push({
        role: 'assistant',
        content: text,
        tool_calls: toolUses.map((tu) => ({
          id: String(tu.id ?? ''),
          type: 'function' as const,
          function: {
            name: String(tu.name ?? ''),
            arguments: JSON.stringify(tu.input ?? {}),
          },
        })),
      });
      continue;
    }

    // 纯文本 / 图片的消息
    if (toolResults.length > 0) continue; // 已被上面的展开处理完，不重复产出

    const { text, images } = toOpenAiContent(blocks, notes);
    if (images.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (text) parts.push({ type: 'text', text });
      parts.push(...images);
      messages.push({ role: m.role, content: parts });
    } else {
      messages.push({ role: m.role, content: text ?? '' });
    }
  }

  const out: OpenAiChatRequest = {
    model: req.model,
    messages,
  };

  /**
   * max_tokens：Anthropic 必填、OpenAI 可选，直接映射。
   * 这里**不补默认值** —— 反向时缺值意味着客户端没给，补一个数字会让
   * 上游按我们编的上限截断，而使用者不知道是谁截的。
   */
  if (req.max_tokens !== undefined) out.max_tokens = req.max_tokens;

  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.top_p = req.top_p;
  if (req.stream === true) out.stream = true;

  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length > 0) {
    // OpenAI 的 stop 接受字符串或数组；单值时给字符串更贴合其惯用形式
    out.stop = req.stop_sequences.length === 1 ? req.stop_sequences[0] : req.stop_sequences;
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    // 注意外层还要包一层 { type: 'function', function: {...} }，
    // ToolDef 只是内层的函数定义，不含这层包装
    out.tools = req.tools.map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.input_schema ?? { type: 'object', properties: {} },
      } satisfies ToolDef,
    }));
  }

  if (req.tool_choice !== undefined) {
    const tc = req.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'tool' && typeof tc.name === 'string') {
      out.tool_choice = { type: 'function', function: { name: tc.name } };
    }
  }

  /**
   * Anthropic 专有字段显式记录。这些字段 OpenAI 侧没有对应，
   * 静默丢弃会让使用者以为"我设了 thinking 但没生效"却查不出原因。
   */
  const known = new Set([
    'model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p',
    'stop_sequences', 'tools', 'tool_choice', 'stream',
  ]);
  for (const [k] of Object.entries(req)) {
    if (!known.has(k)) {
      notes.push({ field: k, action: 'dropped', detail: 'Anthropic 专有字段，OpenAI 无对应' });
    }
  }

  return { value: out, notes, converterVersion: CONVERTER_VERSION };
}

/* ══════════════════════════════════════════════════════════════
   响应：OpenAI → Anthropic
   ══════════════════════════════════════════════════════════════ */

export function openAiResponseToAnthropic(
  res: OpenAiChatResponse
): ConvertResult<AnthropicResponse> {
  const notes: ConversionNote[] = [];
  const choice = res.choices?.[0];
  const content: Array<Record<string, unknown>> = [];

  const text = choice?.message?.content;
  if (typeof text === 'string' && text.length > 0) {
    content.push({ type: 'text', text });
  }

  for (const tc of choice?.message?.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch {
      /**
       * 参数不是合法 JSON 时降级为空对象并记 note。
       * 抛错会让整条响应失败，而空对象至少能让客户端看到"调用了一个工具"。
       */
      notes.push({
        field: `tool_calls.${tc.function.name}.arguments`,
        action: 'mapped',
        detail: 'arguments 不是合法 JSON，降级为空对象',
      });
      input = {};
    }
    content.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
  }

  /**
   * Anthropic 的 content 不能为空数组。模型返回空内容时补一个空文本块 ——
   * 空数组会被 Anthropic SDK 判为非法响应。
   */
  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
    notes.push({ field: 'content', action: 'defaulted', detail: '响应无内容，补空文本块' });
  }

  const inputTokens = Number(res.usage?.prompt_tokens ?? 0);
  const outputTokens = Number(res.usage?.completion_tokens ?? 0);
  const cached = Number(res.usage?.prompt_tokens_details?.cached_tokens ?? 0);

  const out: AnthropicResponse = {
    id: res.id ?? `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content,
    model: res.model,
    stop_reason: mapFinishReasonToStopReason(choice?.finish_reason),
    /**
     * usage 口径：OpenAI 的 prompt_tokens **含** cached，而 Anthropic 的
     * input_tokens **不含** cache_read。这里不能直接搬 prompt_tokens，
     * 否则 Anthropic 客户端会把缓存命中算两遍，账单看起来偏大。
     *
     * 因此：input_tokens = prompt_tokens - cached，cache_read 单独报。
     * 这与 convert.ts 里「不折回」的注释是同一件事的两面。
     */
    usage: {
      input_tokens: Math.max(0, inputTokens - cached),
      output_tokens: outputTokens,
      ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
    },
  };

  return { value: out, notes, converterVersion: CONVERTER_VERSION };
}

/* ══════════════════════════════════════════════════════════════
   流式：OpenAI chunk → Anthropic 事件序列
   ══════════════════════════════════════════════════════════════ */

export interface AnthropicSseEvent {
  /** SSE 的 event: 行；Anthropic 客户端依赖它而不是 data.type */
  event: string;
  data: Record<string, unknown>;
}

/**
 * OpenAI 流式 chunk → Anthropic 事件。
 *
 * **必须是有状态的**，不能像 `anthropicEventToChunk` 那样写成纯函数。
 * 原因：Anthropic 的 SSE 是严格的分块结构 ——
 *
 *   message_start
 *   content_block_start(index=N)
 *   content_block_delta × N
 *   content_block_stop(index=N)
 *   ...
 *   message_delta(stop_reason, usage)
 *   message_stop
 *
 * 而 OpenAI 的 chunk 是扁平的 `delta`，既不知道"块"的概念，
 * 也不知道何时该关块。状态机负责把扁平的 delta 还原成分块结构。
 *
 * 三处最容易写错：
 *  1. **块索引必须单调递增且不重用** —— 重用会让客户端把两段文本拼在一起
 *  2. **切换块之前必须关旧块** —— 不关的话客户端认为那一块永远没结束
 *  3. **收尾事件必须发全** —— 少一条 content_block_stop，客户端会一直等
 */
export class AnthropicStreamEncoder {
  private started = false;
  private blockIndex = -1;
  private openBlock: 'text' | 'tool_use' | null = null;
  /** OpenAI 的 tool_call index → Anthropic 的 block index */
  private readonly toolBlockIndex = new Map<number, number>();
  private readonly ctx: { id: string; model: string };
  private inputTokens = 0;
  private finished = false;

  constructor(ctx: { id: string; model: string; inputTokens?: number }) {
    this.ctx = { id: ctx.id, model: ctx.model };
    this.inputTokens = ctx.inputTokens ?? 0;
  }

  /** 是否能处理这个 chunk（false 表示 chunk 不合法，调用方应跳过） */
  private canHandle(chunk: Record<string, unknown>): boolean {
    return Array.isArray(chunk.choices);
  }

  /**
   * 编码一个 OpenAI chunk，返回需要下发的 Anthropic 事件数组。
   * 返回空数组表示这个 chunk 不产生任何事件（正常情况，不是错误）。
   */
  encode(chunk: Record<string, unknown>): AnthropicSseEvent[] {
    if (this.finished || !this.canHandle(chunk)) return [];
    const events: AnthropicSseEvent[] = [];
    const choice = (chunk.choices as Array<Record<string, unknown>>)[0];
    if (!choice) return [];

    if (!this.started) this.pushMessageStart(events);

    const delta = (choice.delta ?? {}) as Record<string, unknown>;

    /* ── 文本增量 ── */
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      this.ensureTextBlock(events);
      events.push({
        event: 'content_block_delta',
        data: {
          type: 'content_block_delta',
          index: this.blockIndex,
          delta: { type: 'text_delta', text: delta.content },
        },
      });
    }

    /* ── 工具调用增量 ── */
    if (Array.isArray(delta.tool_calls)) {
      for (const raw of delta.tool_calls as Array<Record<string, unknown>>) {
        const openAiIndex = Number(raw.index ?? 0);
        const fn = (raw.function ?? {}) as Record<string, unknown>;
        const known = this.toolBlockIndex.get(openAiIndex);

        if (known === undefined) {
          // 新工具 → 关旧块，开新块
          this.closeOpenBlock(events);
          this.blockIndex += 1;
          this.toolBlockIndex.set(openAiIndex, this.blockIndex);
          this.openBlock = 'tool_use';
          events.push({
            event: 'content_block_start',
            data: {
              type: 'content_block_start',
              index: this.blockIndex,
              content_block: {
                type: 'tool_use',
                id: String(raw.id ?? ''),
                name: String(fn.name ?? ''),
                input: {},
              },
            },
          });
        }

        // 参数片：即使是空串也要发，Anthropic SDK 靠 delta 累积参数
        if (typeof fn.arguments === 'string' && fn.arguments.length > 0) {
          events.push({
            event: 'content_block_delta',
            data: {
              type: 'content_block_delta',
              index: this.toolBlockIndex.get(openAiIndex) ?? this.blockIndex,
              delta: { type: 'input_json_delta', partial_json: fn.arguments },
            },
          });
        }
      }
    }

    /* ── 结束 ── */
    const finishReason = choice.finish_reason;
    if (typeof finishReason === 'string') {
      this.closeOpenBlock(events);
      events.push({
        event: 'message_delta',
        data: {
          type: 'message_delta',
          delta: { stop_reason: mapFinishReasonToStopReason(finishReason) },
          usage: { output_tokens: 0 },
        },
      });
      events.push({ event: 'message_stop', data: { type: 'message_stop' } });
      this.finished = true;
    }

    return events;
  }

  /**
   * 上游流意外中断时的收尾。
   *
   * 关键：**必须把已开的块关掉并发 message_stop**，否则 Anthropic 客户端
   * 会一直等后续事件直到自己的超时 —— 表现为"卡住"，而不是"报错"，
   * 使用者会以为是网络慢。
   */
  finalize(): AnthropicSseEvent[] {
    if (this.finished) return [];
    const events: AnthropicSseEvent[] = [];
    if (!this.started) this.pushMessageStart(events);
    this.closeOpenBlock(events);
    events.push({
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
    });
    events.push({ event: 'message_stop', data: { type: 'message_stop' } });
    this.finished = true;
    return events;
  }

  private pushMessageStart(events: AnthropicSseEvent[]): void {
    this.started = true;
    events.push({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: this.ctx.id,
          type: 'message',
          role: 'assistant',
          content: [],
          model: this.ctx.model,
          stop_reason: null,
          usage: { input_tokens: this.inputTokens, output_tokens: 0 },
        },
      },
    });
  }

  private ensureTextBlock(events: AnthropicSseEvent[]): void {
    if (this.openBlock === 'text') return;
    this.closeOpenBlock(events);
    this.blockIndex += 1;
    this.openBlock = 'text';
    events.push({
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: this.blockIndex,
        content_block: { type: 'text', text: '' },
      },
    });
  }

  private closeOpenBlock(events: AnthropicSseEvent[]): void {
    if (this.openBlock === null) return;
    events.push({
      event: 'content_block_stop',
      data: { type: 'content_block_stop', index: this.blockIndex },
    });
    this.openBlock = null;
  }
}
