/**
 * OpenAI **Responses** 与 **Chat Completions** 的互转（D-58）。
 *
 * ── 为什么需要这一层 ──
 * magpie 生态里有一部分插件（当前是 AStudio）的模型网关只说 Responses：
 * 它们在 `loader()` 里只声明 `{ baseURL, apiKey }`，把地址留给内核拼
 * `/responses`，本身不做任何请求改写。而 AIRouter 的数据面统一按
 * Chat Completions 组装请求体、按 chatcmpl chunk 读流。
 *
 * 两者不是同一份协议：
 *
 *   · 请求：chat 用 `messages[]`，Responses 用 `input[]`；
 *      `max_tokens` → `max_output_tokens`；`system` 消息要提到顶层
 *     `instructions`；
 *   · 响应：`choices[0].message` → `output[]`（且 content 是
 *     `output_text` 项）；tool_calls 变成 `function_call` 项；
 *   · 流式：chat 是 `data: {"choices":[{"delta":…}]}`，Responses 是
 *     `response.output_text.delta` 这类**命名事件**，最后还有一个
 *     `response.completed` 携带 usage。
 *
 * ── 为什么放在传输层（插件 fetch）而不是协议层 ──
 * 协议层的 `ProtocolMode` 是 `openai_chat` / `anthropic_messages` 二元，
 * 它同时被账户表、候选展开、四条投递路径、目录刷新引用。为了一个插件
 * 的 wire 差异去扩那个枚举，等于让"网关支持哪些协议"这件事对所有人改变。
 * 而这里要表达的只是"这家上游怎么说"，本质与 minimax 改写 header、
 * catpaw 改签名同级 —— 属于通道自身特性，包在 fetch 里最贴切。
 *
 * ── 覆盖范围（刻意划定，未实现的一律显式报错或原样透传，不静默丢）──
 * 已实现：
 *   - 请求：system→instructions、messages→input、文本与图片内容块、
 *     tools（function 形）→ Responses 的扁平 tools、tool_choice、
 *     max_tokens→max_output_tokens、temperature、stream
 *   - 非流式响应：output_text / function_call → chatcmpl、usage
 *   - 流式响应：output_text.delta、function_call 参数增量、completed→[DONE]
 * 未实现（如实留白）：
 *   - reasoning 明细回传（Responses 的 reasoning 项与 chat 无对应字段，
 *     直接丢弃，避免把思维链塞进 content 改变语义）
 *   - `previous_response_id` 之类的会话续接（网关无状态，不做）
 *   - audio / file 等非文本模态
 */

/** 请求侧转换结果 */
export interface ResponsesRequestOut {
  body: Record<string, unknown>;
  /** 调用方需要知道是否被要求流式（决定响应怎么读） */
  stream: boolean;
}

/**
 * 判定某条通道是否要走 Responses 桥接。
 *
 * ── 为什么是**显式声明**而不是自动探测 ──
 * 第一版想从 loader 给的 baseURL 猜（"路径里有 responses 就走 Responses"），
 * 但真实值证伪了这个想法：
 *
 *   AStudio  baseURL = https://astronstudio-api-volces-prod.xf-yun.com/model-gateway/v1
 *            真实端点 = .../model-gateway/v1/responses      ← 路径里没有 responses
 *
 * 也就是说**说 Responses 的通道，其 baseURL 未必带 responses 字样**，
 * 而带 gateway / v1 这类字样的通道绝大多数是 chat。按形状猜必然误判，
 * 误判的代价是把一条本来正常的 chat 通道改成 Responses —— 全通道 400，
 * 且错误信息来自上游，指不回这里。
 *
 * 所以改成使用者显式指定（`RESPONSES_PLUGINS=astudio`）。代价是要多配
 * 一行，好处是**只有被点名的那条通道行为改变**，其余一个字节都不动。
 */
export function isResponsesChannel(pluginId: string, declared: ReadonlySet<string>): boolean {
  return declared.has(pluginId);
}

interface ChatMessage {
  role?: string;
  content?: unknown;
  tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
  tool_call_id?: string;
  name?: string;
}

/** 把 chat 的 content（string 或块数组）压成 Responses 的 content 数组 */
function contentParts(content: unknown): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content ? [{ type: 'input_text', text: content }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const part = raw as Record<string, unknown>;
    if (part.type === 'text' && typeof part.text === 'string') {
      out.push({ type: 'input_text', text: part.text });
    } else if (part.type === 'image_url') {
      /**
       * chat 的 `{ image_url: { url } }` → Responses 的 `input_image`。
       * 只搬 url，`detail` 一并带上（两边同名同义）。
       */
      const iu = part.image_url as { url?: string; detail?: string } | undefined;
      if (iu?.url) {
        out.push({ type: 'input_image', image_url: iu.url, ...(iu.detail ? { detail: iu.detail } : {}) });
      }
    }
    /* 其余块类型（document / audio / 未知）不搬：静默搬一个形状不对的
       块，上游会 400，而错误信息指不到这里。少一个块比错一个块好查。 */
  }
  return out;
}

/**
 * Chat Completions 请求体 → Responses 请求体。
 *
 * 不做「看起来能跑」的过度映射：拿不准的字段宁可略去，让上游用默认值，
 * 也不编一个像样的值 —— 后者会让行为差异变成玄学。
 */
export function chatToResponsesRequest(chat: Record<string, unknown>): ResponsesRequestOut {
  const messages = Array.isArray(chat.messages) ? (chat.messages as ChatMessage[]) : [];
  const input: Array<Record<string, unknown>> = [];
  const systemTexts: string[] = [];

  for (const m of messages) {
    const role = m.role ?? 'user';
    if (role === 'system' || role === 'developer') {
      /* Responses 没有 system 消息位，只有顶层 instructions */
      if (typeof m.content === 'string') systemTexts.push(m.content);
      else {
        for (const p of contentParts(m.content)) {
          if (typeof p.text === 'string') systemTexts.push(p.text);
        }
      }
      continue;
    }
    if (role === 'tool') {
      /**
       * chat 的工具结果是一条 role:tool 消息；Responses 用
       * `function_call_output` 项，靠 call_id 关联。
       */
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id ?? '',
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
      continue;
    }
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      /* 先放文本（若有），再逐个放 function_call 项 */
      const parts = contentParts(m.content);
      if (parts.length > 0) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: parts.map((p) => ({ type: 'output_text', text: p.text ?? '' })),
        });
      }
      for (const tc of m.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: tc.id ?? '',
          name: tc.function?.name ?? '',
          arguments: tc.function?.arguments ?? '{}',
        });
      }
      continue;
    }
    const parts = contentParts(m.content);
    if (parts.length === 0) continue;
    input.push({
      type: 'message',
      role: role === 'assistant' ? 'assistant' : 'user',
      content: parts,
    });
  }

  const body: Record<string, unknown> = {
    model: chat.model,
    input,
  };
  if (systemTexts.length > 0) body.instructions = systemTexts.join('\n\n');

  /* max_tokens / max_completion_tokens 都接受，优先取显式上限 */
  const maxOut = chat.max_output_tokens ?? chat.max_tokens ?? chat.max_completion_tokens;
  if (typeof maxOut === 'number' && maxOut > 0) body.max_output_tokens = maxOut;
  if (typeof chat.temperature === 'number') body.temperature = chat.temperature;
  if (typeof chat.top_p === 'number') body.top_p = chat.top_p;

  if (Array.isArray(chat.tools) && chat.tools.length > 0) {
    /**
     * chat 的 tools 是 `[{type:'function', function:{name,description,parameters}}]`，
     * Responses 把它**拍平**成 `[{type:'function', name, description, parameters}]`。
     * 拍平而不是照搬：Responses 侧不认嵌套的 function 字段。
     */
    const flat: Array<Record<string, unknown>> = [];
    for (const t of chat.tools as Array<Record<string, unknown>>) {
      if (t?.type !== 'function') continue;
      const fn = t.function as { name?: string; description?: string; parameters?: unknown } | undefined;
      if (!fn?.name) continue;
      flat.push({
        type: 'function',
        name: fn.name,
        ...(fn.description ? { description: fn.description } : {}),
        ...(fn.parameters ? { parameters: fn.parameters } : {}),
      });
    }
    if (flat.length > 0) body.tools = flat;
  }

  const choice = chat.tool_choice;
  if (choice !== undefined) {
    if (choice === 'auto' || choice === 'none' || choice === 'required') body.tool_choice = choice;
    else if (choice && typeof choice === 'object') {
      const fn = (choice as { function?: { name?: string } }).function;
      if (fn?.name) body.tool_choice = { type: 'function', name: fn.name };
    }
  }

  const stream = chat.stream === true;
  if (stream) body.stream = true;

  return { body, stream };
}

/** 从 Responses 的 output 数组抽出文本 */
function outputText(output: unknown): string {
  if (!Array.isArray(output)) return '';
  let text = '';
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const it = item as Record<string, unknown>;
    if (it.type !== 'message' || !Array.isArray(it.content)) continue;
    for (const c of it.content as Array<Record<string, unknown>>) {
      if (c?.type === 'output_text' && typeof c.text === 'string') text += c.text;
    }
  }
  return text;
}

/** 从 Responses 的 output 数组抽出 function_call（→ chat 的 tool_calls） */
function outputToolCalls(output: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(output)) return [];
  const calls: Array<Record<string, unknown>> = [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    const it = item as Record<string, unknown>;
    if (it.type !== 'function_call') continue;
    calls.push({
      id: it.call_id ?? it.id ?? '',
      type: 'function',
      function: { name: it.name ?? '', arguments: it.arguments ?? '{}' },
    });
  }
  return calls;
}

function usageOf(usage: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Record<string, unknown>;
  const input = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
  const output = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

const FINISH_MAP: Record<string, string> = {
  completed: 'stop',
  incomplete: 'length',
  failed: 'stop',
};

/**
 * 非流式 Responses 响应 → chatcmpl 响应。
 *
 * `incomplete_details.reason === 'max_output_tokens'` 要映射成 `length`：
 * 不映射的话调用方会把"被截断"当成正常结束，静默少掉半句话。
 */
export function responsesToChatResponse(res: Record<string, unknown>, model: string): Record<string, unknown> {
  const text = outputText(res.output);
  const toolCalls = outputToolCalls(res.output);
  const incomplete = res.incomplete_details as { reason?: string } | undefined;

  const message: Record<string, unknown> = { role: 'assistant', content: text };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  let finish = FINISH_MAP[String(res.status ?? 'completed')] ?? 'stop';
  if (incomplete?.reason === 'max_output_tokens') finish = 'length';
  if (toolCalls.length > 0) finish = 'tool_calls';

  const usage = usageOf(res.usage);
  return {
    id: typeof res.id === 'string' ? res.id : `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: typeof res.created_at === 'number' ? res.created_at : Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Responses 流式事件 → chatcmpl chunk 序列。
 *
 * 输入是 SSE 的 `data:` 负载数组（已解析成对象），输出是要发给客户端的
 * chunk 对象数组。**转换是 1:N**：一个 `output_text.delta` 对应一个
 * chunk，而 `response.completed` 要产出「空 delta + finish_reason + usage」
 * 三条信息合成的一条 —— 所以不能按事件一对一映射。
 */
export function responsesEventToChatChunks(
  event: Record<string, unknown>,
  state: { id: string; created: number; model: string; started: boolean },
): Array<Record<string, unknown>> {
  const type = String(event.type ?? '');
  const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
    id: state.id,
    object: 'chat.completion.chunk',
    created: state.created,
    model: state.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

  const out: Array<Record<string, unknown>> = [];
  if (!state.started) {
    state.started = true;
    /**
     * 首个 chunk 按 OpenAI 习惯带 role。**只在需要时补**：
     * 这一帧会占据 out[0]，让"工具调用帧在 out[0]"的直觉失效 ——
     * 所以下面的分支都往 out 里 push，调用方按数组遍历而不是按位置取。
     */
    out.push(chunk({ role: 'assistant', content: '' }, null));
  }

  if (type === 'response.output_text.delta') {
    const d = typeof event.delta === 'string' ? event.delta : '';
    if (d) out.push(chunk({ content: d }, null));
    return out;
  }

  if (type === 'response.output_item.added') {
    /**
     * 工具调用在流里是"先 added 给 name/call_id，再 delta 给参数片段"。
     * chat 侧要求第一帧就带 index + id + name，所以在这里开一条。
     */
    const item = event.item as Record<string, unknown> | undefined;
    if (item?.type === 'function_call') {
      const index = typeof event.output_index === 'number' ? event.output_index : 0;
      out.push(
        chunk(
          {
            tool_calls: [
              {
                index,
                id: item.call_id ?? item.id ?? '',
                type: 'function',
                function: { name: item.name ?? '', arguments: '' },
              },
            ],
          },
          null,
        ),
      );
    }
    return out;
  }

  if (type === 'response.function_call_arguments.delta') {
    const d = typeof event.delta === 'string' ? event.delta : '';
    if (d) {
      const index = typeof event.output_index === 'number' ? event.output_index : 0;
      out.push(chunk({ tool_calls: [{ index, function: { arguments: d } }] }, null));
    }
    return out;
  }

  if (type === 'response.completed' || type === 'response.incomplete') {
    const res = (event.response ?? {}) as Record<string, unknown>;
    const incomplete = res.incomplete_details as { reason?: string } | undefined;
    const hasTools = outputToolCalls(res.output).length > 0;
    let finish = hasTools ? 'tool_calls' : FINISH_MAP[String(res.status ?? 'completed')] ?? 'stop';
    if (incomplete?.reason === 'max_output_tokens') finish = 'length';
    const usage = usageOf(res.usage);
    const last = chunk({}, finish);
    /* usage 放在**最后一帧**（与 OpenAI 的 stream_options.include_usage 一致） */
    if (usage) (last as Record<string, unknown>).usage = usage;
    out.push(last);
    return out;
  }

  if (type === 'response.failed' || type === 'error') {
    /**
     * 不让错误事件悄悄结束流：抛出去由上层按上游失败处理（可 fallback）。
     * 若把它转成一个正常 finish_reason，客户端会以为回答完整。
     */
    const err = (event.response as Record<string, unknown> | undefined)?.error
      ?? (event as Record<string, unknown>).error;
    const msg = (err as Record<string, unknown> | undefined)?.message;
    throw new Error(`responses stream error: ${typeof msg === 'string' ? msg : JSON.stringify(err ?? event)}`);
  }

  /* 其余事件（created / in_progress / content_part.* / reasoning.*）无对应物，忽略 */
  return out;
}
