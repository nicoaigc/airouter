/**
 * OpenAI Chat ↔ Anthropic Messages 双向转换（FR-08）。
 *
 * 覆盖范围是**刻意划定的**，并且在下面逐条列清：
 *
 * 已实现（PRD FR-08 的验收条件所需）：
 *   - 请求：messages（user / assistant / system）、tools、tool_choice、max_tokens、temperature
 *   - 请求：content 数组里的 text / image 块
 *   - 响应：文本内容、stop_reason
 *   - 响应：tool_use ↔ tool_calls
 *   - 流式：message_start / content_block_delta / message_stop ↔ chatcmpl chunk
 *
 * 未实现（明确标注，不假装支持）：
 *   - thinking / reasoning 块的语义映射（两边字段名与含义不同，强行映射会丢信息）
 *   - Anthropic 的 cache_control 断点
 *   - 多模态的 document / audio 块
 *   - OpenAI 的 response_format / logprobs
 *
 * 为什么不强行"全支持"：转换层最怕的不是不支持，而是**静默丢掉字段**。
 * 一个被丢掉的 tool_choice 会让模型行为莫名变化，而日志里看不出任何异常。
 * 因此未知字段走「显式保留到 extensions」而不是丢弃，且转换版本号随响应返回。
 */

/** 转换器版本：每次语义变更必须递增，用于排查"换了版本后行为变了" */
export const CONVERTER_VERSION = '1.0.0-m1';

export interface ToolDef {
  name: string;
  description?: string;
  /** JSON Schema */
  parameters: Record<string, unknown>;
}

/* ══════════════════════════════════════════════════════════════
   OpenAI → Anthropic（请求方向）
   ══════════════════════════════════════════════════════════════ */

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | Array<Record<string, unknown>> | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiChatRequest {
  model: string;
  messages: OpenAiMessage[];
  tools?: Array<{ type: 'function'; function: ToolDef }>;
  tool_choice?: unknown;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  stop?: string | string[];
  stream?: boolean;
  [k: string]: unknown;
}

export interface AnthropicContentBlock {
  type: 'text' | 'image' | 'tool_use' | 'tool_result';
  [k: string]: unknown;
}

export interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: string | AnthropicContentBlock[];
}

export interface AnthropicRequest {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: string;
  tools?: Array<{ name: string; description?: string; input_schema: Record<string, unknown> }>;
  tool_choice?: { type: 'auto' | 'any' | 'tool'; name?: string };
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  stream?: boolean;
  /** 未映射的原始字段，保留以备排查 */
  extensions?: Record<string, unknown>;
}

/**
 * Anthropic 要求 max_tokens 必填，而 OpenAI 里它可选。
 * 缺省时用一个保守值而不是极大值：极大值可能让一次请求消耗远超预期。
 * 这个默认值必须写清楚是估算，且会在响应头里标注被补过。
 */
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

export interface ConversionNote {
  /** 被补齐或丢弃的字段名 */
  field: string;
  action: 'defaulted' | 'dropped' | 'mapped';
  detail: string;
}

export interface ConvertResult<T> {
  value: T;
  notes: ConversionNote[];
  converterVersion: string;
}

/** 把 OpenAI 的 content（可能是字符串或块数组）转成 Anthropic 块数组 */
function toAnthropicBlocks(
  content: OpenAiMessage['content'],
  notes: ConversionNote[]
): AnthropicContentBlock[] {
  if (content === null || content === undefined) return [];
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];

  const out: AnthropicContentBlock[] = [];
  for (const part of content) {
    const p = part as Record<string, unknown>;
    if (p.type === 'text' && typeof p.text === 'string') {
      out.push({ type: 'text', text: p.text });
      continue;
    }
    if (p.type === 'image_url') {
      const url = (p.image_url as Record<string, unknown> | undefined)?.url;
      if (typeof url === 'string' && url.startsWith('data:')) {
        // data URL → Anthropic 的 base64 source
        const m = /^data:([^;]+);base64,(.*)$/.exec(url);
        if (m) {
          out.push({
            type: 'image',
            source: { type: 'base64', media_type: m[1], data: m[2] },
          });
          continue;
        }
      }
      if (typeof url === 'string') {
        // Anthropic 也支持 url 来源
        out.push({ type: 'image', source: { type: 'url', url } });
        continue;
      }
      notes.push({ field: 'image_url', action: 'dropped', detail: 'image_url 缺少可用 url' });
      continue;
    }
    // 未识别的块类型：保留原始结构，不静默丢弃
    notes.push({
      field: `content.${String(p.type)}`,
      action: 'mapped',
      detail: '未识别的块类型，原样透传',
    });
    out.push({ ...(p as AnthropicContentBlock) });
  }
  return out;
}

/**
 * OpenAI 请求 → Anthropic 请求。
 *
 * 三处必须做映射转换而**不是**改名的地方：
 *  1. system 消息：Anthropic 把它提成顶层 `system` 字段，不放在 messages 里
 *  2. tool 结果：OpenAI 的 role:'tool' 要变成 Anthropic 的
 *     user 消息里的 tool_result 块
 *  3. assistant 的 tool_calls：要变成 tool_use 块
 * 这三处如果只改字段名，上游会直接 400，而不是行为略有偏差。
 */
export function openAiToAnthropic(
  req: OpenAiChatRequest
): ConvertResult<AnthropicRequest> {
  const notes: ConversionNote[] = [];
  const systemParts: string[] = [];
  const messages: AnthropicMessage[] = [];
  const extensions: Record<string, unknown> = {};
  /** 上一条产出是否为 tool 结果：只有连续多个 tool 结果才允许合并 */
  let lastWasToolResult = false;

  for (const m of req.messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((b) => String((b as Record<string, unknown>).text ?? '')).join('\n')
          : '';
      if (text) systemParts.push(text);
      continue;
    }

    if (m.role === 'tool') {
      /**
       * OpenAI 的 tool 结果是一条独立消息；Anthropic 要求它成为
       * **紧跟在 assistant(tool_use) 之后** 的 user 消息里的 tool_result 块。
       *
       * 这里的关键是"合并到哪一条"。规则只有一条：
       * 只与「上一条也是 tool 结果产出的 user 消息」合并。
       * 若上一条是普通 user 提问，绝不能把 tool_result 塞进去 ——
       * 那会变成 [user("查一下"), tool_result]，语义上等于
       * "用户在说话的同时给了工具结果"，上游行为会不可预期。
       *
       * 用 `lastWasToolResult` 标记而不是判断 content 里有没有 tool_result：
       * 后者会把"用户自己贴的 tool_result"也误判成可合并目标。
       */
      const block: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id ?? '',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      };
      const last = messages[messages.length - 1];
      if (lastWasToolResult && last && last.role === 'user') {
        if (Array.isArray(last.content)) {
          last.content.push(block);
        } else if (typeof last.content === 'string') {
          last.content = [{ type: 'text', text: last.content }, block];
        }
      } else {
        messages.push({ role: 'user', content: [block] });
      }
      lastWasToolResult = true;
      continue;
    }
    // 其余角色一旦出现，就结束"连续 tool 结果"的合并窗口
    lastWasToolResult = false;

    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const blocks: AnthropicContentBlock[] = [];
      const textBlocks = toAnthropicBlocks(m.content, notes);
      blocks.push(...textBlocks);
      for (const tc of m.tool_calls) {
        let input: unknown = {};
        try {
          input = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {
          /**
           * 参数不是合法 JSON 时不抛错，而是原样保留字符串。
           * 抛错会让一个"上游历史消息略有问题"的请求完全失败，
           * 而把它当空对象传下去至少还有机会成功。
           */
          notes.push({
            field: `tool_calls.${tc.function.name}.arguments`,
            action: 'mapped',
            detail: 'arguments 不是合法 JSON，降级为空对象',
          });
          input = {};
        }
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input });
      }
      messages.push({ role: 'assistant', content: blocks });
      continue;
    }

    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks = toAnthropicBlocks(m.content, notes);
    /**
     * Anthropic 不接受空 content。空的 assistant 消息在 OpenAI 侧偶有出现
     * （如只带 tool_calls 但已在上面的分支处理），这里补一个空文本块保底。
     */
    if (blocks.length === 0) {
      notes.push({ field: 'messages.content', action: 'defaulted', detail: '空 content 补为空文本块' });
      messages.push({ role, content: [{ type: 'text', text: '' }] });
    } else {
      messages.push({ role, content: blocks });
    }
  }

  const out: AnthropicRequest = {
    model: req.model,
    max_tokens: req.max_tokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages,
  };

  if (req.max_tokens === undefined) {
    notes.push({
      field: 'max_tokens',
      action: 'defaulted',
      detail: `Anthropic 要求必填，补默认 ${DEFAULT_ANTHROPIC_MAX_TOKENS}`,
    });
  }
  if (systemParts.length > 0) out.system = systemParts.join('\n\n');

  if (req.tools && req.tools.length > 0) {
    out.tools = req.tools.map((t) => ({
      name: t.function.name,
      ...(t.function.description ? { description: t.function.description } : {}),
      input_schema: t.function.parameters ?? { type: 'object', properties: {} },
    }));
  }

  if (req.tool_choice !== undefined) {
    const tc = req.tool_choice;
    if (tc === 'auto') out.tool_choice = { type: 'auto' };
    else if (tc === 'none') {
      // Anthropic 没有 "none"，只能不传 tools（不传即不允许）
      notes.push({ field: 'tool_choice', action: 'mapped', detail: 'none → 删除 tools' });
      delete out.tools;
    } else if (tc === 'required') out.tool_choice = { type: 'any' };
    else if (typeof tc === 'object' && tc !== null) {
      const fn = (tc as Record<string, unknown>).function as Record<string, unknown> | undefined;
      if (typeof fn?.name === 'string') out.tool_choice = { type: 'tool', name: fn.name };
    }
  }

  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.top_p = req.top_p;
  if (req.stop !== undefined) {
    out.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  }
  if (req.stream === true) out.stream = true;

  /**
   * 未映射字段显式收集，而不是默默丢掉。
   * 收集后由调用方决定是否记日志 —— 让"哪些字段没被转换"这件事可观测。
   */
  const known = new Set([
    'model', 'messages', 'tools', 'tool_choice', 'max_tokens',
    'temperature', 'top_p', 'stop', 'stream',
  ]);
  for (const [k, v] of Object.entries(req)) {
    if (!known.has(k)) {
      extensions[k] = v;
      notes.push({ field: k, action: 'dropped', detail: 'OpenAI 专有字段，Anthropic 无对应' });
    }
  }
  if (Object.keys(extensions).length > 0) out.extensions = extensions;

  return { value: out, notes, converterVersion: CONVERTER_VERSION };
}

/* ══════════════════════════════════════════════════════════════
   Anthropic → OpenAI（响应方向）
   ══════════════════════════════════════════════════════════════ */

export interface AnthropicResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  content: Array<Record<string, unknown>>;
  model: string;
  stop_reason: string | null;
  stop_sequence?: string | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/** Anthropic stop_reason → OpenAI finish_reason */
function mapStopReason(reason: string | null): string {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    default:
      // null 或未知：OpenAI 侧用 stop 兜底，避免客户端拿到非法枚举
      return 'stop';
  }
}

export interface OpenAiChatResponse {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason: string;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
  };
}

export function anthropicToOpenAi(
  res: AnthropicResponse,
  opts: { createdAt?: number } = {}
): ConvertResult<OpenAiChatResponse> {
  const notes: ConversionNote[] = [];
  const texts: string[] = [];
  const toolCalls: NonNullable<OpenAiChatResponse['choices'][0]['message']['tool_calls']> = [];

  for (const block of res.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
      continue;
    }
    if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? ''),
        type: 'function',
        function: {
          name: String(block.name ?? ''),
          // OpenAI 的 arguments 是 JSON 字符串，Anthropic 是对象 → 必须序列化
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
      continue;
    }
    notes.push({
      field: `content.${String(block.type)}`,
      action: 'dropped',
      detail: 'OpenAI 响应结构里无对应位置',
    });
  }

  const usage = res.usage ?? {};
  const input = Number(usage.input_tokens ?? 0);
  const output = Number(usage.output_tokens ?? 0);
  /**
   * Anthropic 把缓存读/写单独报，OpenAI 把 cache 放在 prompt_tokens_details。
   * 这里**不**把 cache_read 折进 prompt_tokens —— Anthropic 的 input_tokens
   * 本身就不含 cache_read，两边的"input"口径本来就不同，
   * 强行折进去会让 prompt_tokens 比上游真实用量大，看起来像"网关偷加 token"。
   * 折回的逻辑统一放在 api 层的 normalizeUsage 里，那里有完整上下文。
   */
  const cached = Number(usage.cache_read_input_tokens ?? 0);

  const out: OpenAiChatResponse = {
    id: res.id,
    object: 'chat.completion',
    created: opts.createdAt ?? Math.floor(Date.now() / 1000),
    model: res.model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: texts.length > 0 ? texts.join('') : (toolCalls.length > 0 ? null : ''),
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: mapStopReason(res.stop_reason),
    }],
    usage: {
      prompt_tokens: input,
      completion_tokens: output,
      total_tokens: input + output,
      ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    },
  };

  return { value: out, notes, converterVersion: CONVERTER_VERSION };
}

/* ══════════════════════════════════════════════════════════════
   流式事件映射
   ══════════════════════════════════════════════════════════════ */

/**
 * Anthropic SSE 事件 → OpenAI chunk。
 *
 * 返回 null 表示该事件不需要下发给客户端（如 ping、纯元信息事件）。
 * 明确返回 null 而不是空对象，是为了让调用方刻意处理"什么都不发"这个情况。
 */
export function anthropicEventToChunk(
  event: Record<string, unknown>,
  ctx: { id: string; model: string; created: number }
): Record<string, unknown> | null {
  const type = String(event.type ?? '');

  if (type === 'content_block_delta') {
    const delta = event.delta as Record<string, unknown> | undefined;
    if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
      return chunkOf(ctx, { role: 'assistant', content: delta.text }, null);
    }
    if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      /**
       * 工具参数是逐片下发的。OpenAI 侧同样是逐片，
       * 但它要求首片带 function.name，后续片只带 arguments。
       * 这里无法知道 name（在 content_block_start 里），故由调用方在
       * content_block_start 时先发一个带 name 的空参数 chunk。
       */
      return chunkOf(ctx, { tool_calls: [{ index: 0, function: { arguments: delta.partial_json } }] }, null);
    }
    return null;
  }

  if (type === 'content_block_start') {
    const block = event.content_block as Record<string, unknown> | undefined;
    if (block?.type === 'tool_use') {
      return chunkOf(ctx, {
        tool_calls: [{
          index: 0,
          id: String(block.id ?? ''),
          type: 'function',
          function: { name: String(block.name ?? ''), arguments: '' },
        }],
      }, null);
    }
    return null;
  }

  if (type === 'message_delta') {
    const delta = event.delta as Record<string, unknown> | undefined;
    const reason = typeof delta?.stop_reason === 'string' ? delta.stop_reason : null;
    if (reason) {
      return chunkOf(ctx, {}, mapStopReason(reason));
    }
    return null;
  }

  // message_start / message_stop / ping / content_block_stop：不产生 OpenAI chunk
  return null;
}

function chunkOf(
  ctx: { id: string; model: string; created: number },
  delta: Record<string, unknown>,
  finishReason: string | null
): Record<string, unknown> {
  return {
    id: ctx.id,
    object: 'chat.completion.chunk',
    created: ctx.created,
    model: ctx.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}
