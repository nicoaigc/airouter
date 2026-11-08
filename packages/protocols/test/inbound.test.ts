/**
 * 入站转换测试：Anthropic 客户端 → OpenAI 上游（FR-08 反向）。
 *
 * 重点覆盖「只改字段名就会 400」的那几处：
 *   1. system 必须提到首位
 *   2. 一条 Anthropic user 消息的多个 tool_result 要展开成多条 role:'tool'
 *   3. usage 口径：OpenAI 的 prompt_tokens 含 cached，Anthropic 不含
 *   4. 流式状态机：块索引单调、切块前必关块、收尾事件必须发全
 */
import { describe, it, expect } from 'vitest';
import {
  anthropicRequestToOpenAi,
  openAiResponseToAnthropic,
  AnthropicStreamEncoder,
  type AnthropicRequest,
  type OpenAiChatResponse,
} from '@airouter/protocols';

describe('anthropicRequestToOpenAi', () => {
  const base = (over: Partial<AnthropicRequest> = {}): AnthropicRequest => ({
    model: 'claude-3-5-sonnet',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'hello' }],
    ...over,
  });

  it('system 提到 messages 首位（放别处上游会静默忽略）', () => {
    const { value } = anthropicRequestToOpenAi(base({ system: 'you are terse' }));
    expect(value.messages[0]).toEqual({ role: 'system', content: 'you are terse' });
    expect(value.messages).toHaveLength(2);
  });

  it('无 system 时不插入空 system 消息', () => {
    const { value } = anthropicRequestToOpenAi(base());
    expect(value.messages).toHaveLength(1);
    expect(value.messages[0]?.role).toBe('user');
  });

  it('一条 user 消息里的多个 tool_result 展开成多条 role:tool', () => {
    const { value } = anthropicRequestToOpenAi(base({
      messages: [
        { role: 'user', content: 'do things' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_a', name: 'get_weather', input: { city: 'SH' } },
            { type: 'tool_use', id: 'call_b', name: 'get_time', input: {} },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_a', content: 'sunny' },
            { type: 'tool_result', tool_use_id: 'call_b', content: '10:00' },
          ],
        },
      ],
    }));

    const toolMsgs = value.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(2);
    expect(toolMsgs[0]).toMatchObject({ role: 'tool', tool_call_id: 'call_a', content: 'sunny' });
    expect(toolMsgs[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_b', content: '10:00' });
  });

  it('assistant 的 tool_use 转成 tool_calls，arguments 是 JSON 字符串', () => {
    const { value } = anthropicRequestToOpenAi(base({
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'let me check' },
            { type: 'tool_use', id: 'call_x', name: 'lookup', input: { q: 'a', n: 2 } },
          ],
        },
      ],
    }));

    const assistant = value.messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toBe('let me check');
    expect(assistant?.tool_calls).toHaveLength(1);
    expect(assistant?.tool_calls?.[0]?.id).toBe('call_x');
    expect(assistant?.tool_calls?.[0]?.function.name).toBe('lookup');
    // OpenAI 要求 arguments 是字符串而不是对象
    expect(typeof assistant?.tool_calls?.[0]?.function.arguments).toBe('string');
    expect(JSON.parse(assistant!.tool_calls![0]!.function.arguments)).toEqual({ q: 'a', n: 2 });
  });

  it('tool_result 的块数组内容被压平成字符串', () => {
    const { value } = anthropicRequestToOpenAi(base({
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'c1',
          content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }],
        }],
      }],
    }));
    expect(value.messages[0]).toMatchObject({ role: 'tool', content: 'line1line2' });
  });

  it('图片块转成 image_url 的 data URL', () => {
    const { value } = anthropicRequestToOpenAi(base({
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'what is this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
        ],
      }],
    }));
    const parts = value.messages[0]?.content as Array<Record<string, unknown>>;
    expect(Array.isArray(parts)).toBe(true);
    expect(parts[0]).toEqual({ type: 'text', text: 'what is this' });
    expect((parts[1] as { image_url: { url: string } }).image_url.url).toBe('data:image/png;base64,AAA');
  });

  it('tools 转成 OpenAI 的 tools 包装结构', () => {
    const { value } = anthropicRequestToOpenAi(base({
      tools: [{
        name: 'get_weather',
        description: 'weather lookup',
        input_schema: { type: 'object', properties: { city: { type: 'string' } } },
      }],
    }));
    expect(value.tools).toHaveLength(1);
    expect(value.tools?.[0]?.type).toBe('function');
    expect(value.tools?.[0]?.function.name).toBe('get_weather');
    expect(value.tools?.[0]?.function.parameters).toMatchObject({ type: 'object' });
  });

  it('tool_choice: auto / any / tool 三态映射', () => {
    expect(anthropicRequestToOpenAi(base({ tool_choice: { type: 'auto' } })).value.tool_choice).toBe('auto');
    expect(anthropicRequestToOpenAi(base({ tool_choice: { type: 'any' } })).value.tool_choice).toBe('required');
    expect(
      anthropicRequestToOpenAi(base({ tool_choice: { type: 'tool', name: 'f' } })).value.tool_choice,
    ).toEqual({ type: 'function', function: { name: 'f' } });
  });

  it('stop_sequences 单值时给字符串，多值时给数组', () => {
    expect(anthropicRequestToOpenAi(base({ stop_sequences: ['END'] })).value.stop).toBe('END');
    expect(anthropicRequestToOpenAi(base({ stop_sequences: ['A', 'B'] })).value.stop).toEqual(['A', 'B']);
  });

  it('Anthropic 专有字段（thinking / metadata）被记入 notes 而不是静默丢弃', () => {
    const req = base() as AnthropicRequest & Record<string, unknown>;
    req.thinking = { type: 'enabled', budget_tokens: 1024 };
    req.metadata = { user_id: 'u1' };

    const { notes } = anthropicRequestToOpenAi(req);
    const fields = notes.map((n) => n.field);
    expect(fields).toContain('thinking');
    expect(fields).toContain('metadata');
  });
});

describe('openAiResponseToAnthropic', () => {
  const resp = (over: Partial<OpenAiChatResponse> = {}): OpenAiChatResponse => ({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'gpt-4o',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'hello there' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    ...over,
  });

  it('纯文本响应的 stop_reason 是 end_turn', () => {
    const { value } = openAiResponseToAnthropic(resp());
    expect(value.content).toEqual([{ type: 'text', text: 'hello there' }]);
    expect(value.stop_reason).toBe('end_turn');
    expect(value.type).toBe('message');
  });

  it('finish_reason=length → stop_reason=max_tokens', () => {
    const { value } = openAiResponseToAnthropic(resp({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: 'x' },
        finish_reason: 'length',
      }],
    }));
    expect(value.stop_reason).toBe('max_tokens');
  });

  it('tool_calls 转成 tool_use 块，arguments 反序列化成对象', () => {
    const { value } = openAiResponseToAnthropic(resp({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"SH"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }));

    expect(value.stop_reason).toBe('tool_use');
    const block = value.content[0] as Record<string, unknown>;
    expect(block.type).toBe('tool_use');
    expect(block.name).toBe('get_weather');
    // Anthropic 要求 input 是对象
    expect(block.input).toEqual({ city: 'SH' });
  });

  it('arguments 不是合法 JSON 时降级为空对象并记 note', () => {
    const { value, notes } = openAiResponseToAnthropic(resp({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{bad' } }],
        },
        finish_reason: 'tool_calls',
      }],
    }));
    expect((value.content[0] as Record<string, unknown>).input).toEqual({});
    expect(notes.some((n) => n.detail.includes('JSON'))).toBe(true);
  });

  it('usage 口径：input_tokens 要减去 cached（含→不含）', () => {
    const { value } = openAiResponseToAnthropic(resp({
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 60 },
      },
    }));
    // OpenAI 的 prompt_tokens 含 cached；Anthropic 的 input_tokens 不含
    expect(value.usage?.input_tokens).toBe(40);
    expect(value.usage?.cache_read_input_tokens).toBe(60);
    expect(value.usage?.output_tokens).toBe(20);
  });

  it('无 cached 时 input_tokens 等于 prompt_tokens 且不出现 cache 字段', () => {
    const { value } = openAiResponseToAnthropic(resp());
    expect(value.usage?.input_tokens).toBe(100);
    expect(value.usage?.cache_read_input_tokens).toBeUndefined();
  });

  it('cached 大于 prompt 时不会出现负数 input_tokens', () => {
    const { value } = openAiResponseToAnthropic(resp({
      usage: {
        prompt_tokens: 10,
        completion_tokens: 1,
        total_tokens: 11,
        prompt_tokens_details: { cached_tokens: 50 },
      },
    }));
    expect(value.usage?.input_tokens).toBe(0);
  });

  it('空响应的 content 补一个空文本块（空数组非法）', () => {
    const { value } = openAiResponseToAnthropic(resp({
      choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
    }));
    expect(value.content).toHaveLength(1);
    expect((value.content[0] as Record<string, unknown>).type).toBe('text');
  });
});

describe('AnthropicStreamEncoder 流式状态机', () => {
  const mk = () => new AnthropicStreamEncoder({ id: 'msg_1', model: 'claude-sonnet' });

  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
    id: 'c1',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });

  it('首个 chunk 前必发 message_start', () => {
    const events = mk().encode(chunk({ content: 'hi' }));
    expect(events[0]?.event).toBe('message_start');
    expect((events[0]?.data.message as Record<string, unknown>).type).toBe('message');
  });

  it('文本增量产生 content_block_start + delta，且 index 一致', () => {
    const events = mk().encode(chunk({ content: 'hello' }));
    const start = events.find((e) => e.event === 'content_block_start');
    const delta = events.find((e) => e.event === 'content_block_delta');
    expect(start).toBeDefined();
    expect(delta).toBeDefined();
    expect(start?.data.index).toBe(delta?.data.index);
    expect((delta?.data.delta as Record<string, unknown>).text).toBe('hello');
  });

  it('连续文本 delta 复用同一个块，不重复开块', () => {
    const enc = mk();
    const first = enc.encode(chunk({ content: 'a' }));
    const second = enc.encode(chunk({ content: 'b' }));
    expect(first.filter((e) => e.event === 'content_block_start')).toHaveLength(1);
    // 第二个 chunk 不应再有 content_block_start
    expect(second.filter((e) => e.event === 'content_block_start')).toHaveLength(0);
    expect(second.filter((e) => e.event === 'content_block_delta')).toHaveLength(1);
  });

  it('文本切到工具调用时，先关文本块再开工具块', () => {
    const enc = mk();
    enc.encode(chunk({ content: 'thinking' }));
    const events = enc.encode(chunk({
      tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '' } }],
    }));

    const stopIdx = events.findIndex((e) => e.event === 'content_block_stop');
    const startIdx = events.findIndex((e) => e.event === 'content_block_start');
    // 关块必须发生在开新块之前，否则客户端认为旧块永不结束
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(stopIdx);
    expect(events[startIdx]?.data.index).toBe(1);
  });

  it('工具参数分片累积到同一个块', () => {
    const enc = mk();
    const first = enc.encode(chunk({
      tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a"' } }],
    }));
    const second = enc.encode(chunk({
      tool_calls: [{ index: 0, function: { arguments: ':1}' } }],
    }));

    const deltas = second.filter((e) => e.event === 'content_block_delta');
    expect(deltas).toHaveLength(1);
    expect((deltas[0]?.data.delta as Record<string, unknown>).partial_json).toBe(':1}');

    /**
     * 断言的是「与首次同块」，不是「等于某个字面量」。
     *
     * 块索引取决于前面有没有块：只有工具时首块是 0，有文本时才是 1。
     * 写死字面量会把测试绑在偶然的初始状态上，换个前置条件就错。
     */
    const firstStart = first.find((e) => e.event === 'content_block_start');
    expect(deltas[0]?.data.index).toBe(firstStart?.data.index);
    // 第二次不应重新开块
    expect(second.filter((e) => e.event === 'content_block_start')).toHaveLength(0);
  });

  it('两个并行工具调用有各自的块索引', () => {
    const enc = mk();
    enc.encode(chunk({
      tool_calls: [
        { index: 0, id: 'c0', function: { name: 'f0', arguments: '' } },
        { index: 1, id: 'c1', function: { name: 'f1', arguments: '' } },
      ],
    }));
    const events = enc.encode(chunk({
      tool_calls: [
        { index: 0, function: { arguments: '{"x":1}' } },
        { index: 1, function: { arguments: '{"y":2}' } },
      ],
    }));

    const deltas = events.filter((e) => e.event === 'content_block_delta');
    expect(deltas).toHaveLength(2);
    // 两个工具必须落在不同块上
    expect(deltas[0]?.data.index).not.toBe(deltas[1]?.data.index);
  });

  it('finish_reason 时发 message_delta + message_stop，并在其后不再产事件', () => {
    const enc = mk();
    const events = enc.encode(chunk({ content: 'x' }, 'stop'));
    expect(events.some((e) => e.event === 'message_delta')).toBe(true);
    expect(events.some((e) => e.event === 'message_stop')).toBe(true);

    // 结束后再来 chunk 应被忽略（幂等）
    expect(enc.encode(chunk({ content: 'late' }))).toHaveLength(0);
  });

  it('finish_reason=length → message_delta 里 stop_reason 是 max_tokens', () => {
    const events = mk().encode(chunk({ content: 'x' }, 'length'));
    const md = events.find((e) => e.event === 'message_delta');
    expect((md?.data.delta as Record<string, unknown>).stop_reason).toBe('max_tokens');
  });

  it('finalize 对未结束的流补齐收尾事件（否则客户端一直等）', () => {
    const enc = mk();
    enc.encode(chunk({ content: 'partial' }));
    const tail = enc.finalize();

    expect(tail.some((e) => e.event === 'content_block_stop')).toBe(true);
    expect(tail.some((e) => e.event === 'message_delta')).toBe(true);
    expect(tail.some((e) => e.event === 'message_stop')).toBe(true);
  });

  it('finalize 对已结束的流不重复发事件', () => {
    const enc = mk();
    enc.encode(chunk({ content: 'x' }, 'stop'));
    expect(enc.finalize()).toHaveLength(0);
  });

  it('finalize 对完全没开始的流也发完整序列', () => {
    const tail = mk().finalize();
    expect(tail[0]?.event).toBe('message_start');
    expect(tail.some((e) => e.event === 'message_stop')).toBe(true);
  });

  it('非法 chunk（无 choices）不抛错也不产事件', () => {
    expect(mk().encode({ foo: 'bar' })).toHaveLength(0);
    expect(mk().encode({})).toHaveLength(0);
  });

  it('全序列事件顺序合法：start → block_start → delta → block_stop → message_delta → message_stop', () => {
    const enc = mk();
    const all = [
      ...enc.encode(chunk({ content: 'hi' }, 'stop')),
    ];
    const names = all.map((e) => e.event);
    expect(names[0]).toBe('message_start');
    expect(names).toContain('content_block_start');
    expect(names).toContain('content_block_delta');
    expect(names).toContain('content_block_stop');
    expect(names[names.length - 2]).toBe('message_delta');
    expect(names[names.length - 1]).toBe('message_stop');

    // block_stop 必须在 message_delta 之前
    expect(names.indexOf('content_block_stop')).toBeLessThan(names.indexOf('message_delta'));
  });
});
