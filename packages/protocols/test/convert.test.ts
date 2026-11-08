/**
 * 协议转换（FR-08）。
 *
 * 断言重点不是"字段改名对不对"，而是三处**必须重排结构**的地方：
 * system 提顶层、tool 结果变 tool_result 块、assistant 的 tool_calls 变 tool_use 块。
 * 这三处如果只改字段名，上游会直接 400。
 */
import { describe, it, expect } from 'vitest';
import {
  anthropicEventToChunk,
  anthropicToOpenAi,
  CONVERTER_VERSION,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  openAiToAnthropic,
  type AnthropicResponse,
  type OpenAiChatRequest,
} from '@airouter/protocols';

describe('A. 请求：OpenAI → Anthropic', () => {
  it('system 消息提到顶层，不进 messages', () => {
    const req: OpenAiChatRequest = {
      model: 'm',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' },
      ],
    };
    const { value } = openAiToAnthropic(req);
    expect(value.system).toBe('你是助手');
    expect(value.messages).toHaveLength(1);
    expect(value.messages[0]?.role).toBe('user');
  });

  it('多条 system 用空行合并（Anthropic 只接受一个 system）', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [
        { role: 'system', content: 'A' },
        { role: 'system', content: 'B' },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(value.system).toBe('A\n\nB');
  });

  it('max_tokens 缺失时补默认值，并记 note（不静默补）', () => {
    const { value, notes } = openAiToAnthropic({
      model: 'm', messages: [{ role: 'user', content: 'hi' }],
    });
    expect(value.max_tokens).toBe(DEFAULT_ANTHROPIC_MAX_TOKENS);
    expect(notes.some((n) => n.field === 'max_tokens' && n.action === 'defaulted')).toBe(true);
  });

  it('assistant 的 tool_calls → tool_use 块', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [
        { role: 'user', content: '天气如何' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1', type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"北京"}' },
          }],
        },
      ],
    });
    const assistant = value.messages.find((m) => m.role === 'assistant');
    expect(assistant).toBeTruthy();
    const blocks = assistant!.content as Array<Record<string, unknown>>;
    const use = blocks.find((b) => b.type === 'tool_use');
    expect(use?.name).toBe('get_weather');
    expect(use?.id).toBe('call_1');
    expect(use?.input).toEqual({ city: '北京' });
  });

  it('role:tool 消息 → user 消息里的 tool_result 块', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [
        { role: 'user', content: '查一下' },
        {
          role: 'assistant', content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: '结果内容' },
      ],
    });
    const last = value.messages[value.messages.length - 1];
    expect(last?.role).toBe('user');
    const blocks = last!.content as Array<Record<string, unknown>>;
    const result = blocks.find((b) => b.type === 'tool_result');
    expect(result?.tool_use_id).toBe('c1');
    expect(result?.content).toBe('结果内容');
  });

  it('多个连续 tool 结果合并进同一条 user 消息（Anthropic 不接受连续两条 user）', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [
        { role: 'user', content: 'x' },
        { role: 'tool', tool_call_id: 'c1', content: 'r1' },
        { role: 'tool', tool_call_id: 'c2', content: 'r2' },
      ],
    });
    // user + 一条合并后的 user
    expect(value.messages).toHaveLength(2);
    const blocks = value.messages[1]!.content as Array<Record<string, unknown>>;
    expect(blocks.filter((b) => b.type === 'tool_result')).toHaveLength(2);
  });

  it('tools 的 parameters → input_schema', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{
        type: 'function',
        function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } },
      }],
    });
    expect(value.tools?.[0]?.name).toBe('f');
    expect(value.tools?.[0]?.input_schema).toEqual({ type: 'object', properties: {} });
  });

  it('tool_choice 三态映射：auto / required / none', () => {
    const base = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }] };
    expect(openAiToAnthropic({ ...base, tool_choice: 'auto' }).value.tool_choice).toEqual({ type: 'auto' });
    expect(openAiToAnthropic({ ...base, tool_choice: 'required' }).value.tool_choice).toEqual({ type: 'any' });

    const none = openAiToAnthropic({
      ...base,
      tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
      tool_choice: 'none',
    });
    // none → 删掉 tools（Anthropic 没这个枚举）
    expect(none.value.tools).toBeUndefined();
  });

  it('图片 data URL → base64 source', () => {
    const { value } = openAiToAnthropic({
      model: 'm',
      messages: [{
        role: 'user',
        content: [{
          type: 'image_url',
          image_url: { url: 'data:image/png;base64,AAAA' },
        }],
      }],
    });
    const blocks = value.messages[0]!.content as Array<Record<string, unknown>>;
    expect(blocks[0]?.type).toBe('image');
    expect((blocks[0]?.source as Record<string, unknown>).type).toBe('base64');
    expect((blocks[0]?.source as Record<string, unknown>).media_type).toBe('image/png');
  });

  it('stop → stop_sequences（字符串也接受）', () => {
    expect(openAiToAnthropic({
      model: 'm', messages: [{ role: 'user', content: 'x' }], stop: 'END',
    }).value.stop_sequences).toEqual(['END']);
    expect(openAiToAnthropic({
      model: 'm', messages: [{ role: 'user', content: 'x' }], stop: ['A', 'B'],
    }).value.stop_sequences).toEqual(['A', 'B']);
  });

  it('未映射字段进 extensions 且记 note（不静默丢弃）', () => {
    const { value, notes } = openAiToAnthropic({
      model: 'm',
      messages: [{ role: 'user', content: 'x' }],
      response_format: { type: 'json_object' },
      logprobs: true,
    });
    expect(value.extensions).toMatchObject({ response_format: { type: 'json_object' } });
    expect(notes.filter((n) => n.action === 'dropped').length).toBeGreaterThanOrEqual(2);
  });

  it('带 converterVersion（排查"换版本后行为变了"）', () => {
    const r = openAiToAnthropic({ model: 'm', messages: [{ role: 'user', content: 'x' }] });
    expect(r.converterVersion).toBe(CONVERTER_VERSION);
  });

  it('非法 tool arguments 不抛错，降级为空对象并记 note', () => {
    const r = openAiToAnthropic({
      model: 'm',
      messages: [{
        role: 'assistant', content: null,
        tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{broken' } }],
      }],
    });
    const blocks = r.value.messages[0]!.content as Array<Record<string, unknown>>;
    const use = blocks.find((b) => b.type === 'tool_use');
    expect(use?.input).toEqual({});
    expect(r.notes.some((n) => n.detail.includes('合法 JSON'))).toBe(true);
  });
});

describe('B. 响应：Anthropic → OpenAI', () => {
  const base: AnthropicResponse = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-x',
    content: [{ type: 'text', text: '你好' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  it('文本内容、usage、finish_reason 正确', () => {
    const { value } = anthropicToOpenAi(base);
    expect(value.choices[0]?.message.content).toBe('你好');
    expect(value.choices[0]?.finish_reason).toBe('stop');
    expect(value.usage.prompt_tokens).toBe(10);
    expect(value.usage.completion_tokens).toBe(5);
    expect(value.usage.total_tokens).toBe(15);
  });

  it('多个 text 块拼接', () => {
    const { value } = anthropicToOpenAi({
      ...base, content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }],
    });
    expect(value.choices[0]?.message.content).toBe('AB');
  });

  it('tool_use 块 → tool_calls，且 arguments 是 JSON 字符串', () => {
    const { value } = anthropicToOpenAi({
      ...base,
      content: [{ type: 'tool_use', id: 'tu1', name: 'get_weather', input: { city: '北京' } }],
      stop_reason: 'tool_use',
    });
    const tc = value.choices[0]?.message.tool_calls?.[0];
    expect(tc?.id).toBe('tu1');
    expect(tc?.function.name).toBe('get_weather');
    // OpenAI 规范要求 arguments 是字符串，不是对象
    expect(typeof tc?.function.arguments).toBe('string');
    expect(JSON.parse(tc!.function.arguments)).toEqual({ city: '北京' });
    expect(value.choices[0]?.finish_reason).toBe('tool_calls');
  });

  it('只有 tool_use 时 content 为 null（不是空串）', () => {
    const { value } = anthropicToOpenAi({
      ...base,
      content: [{ type: 'tool_use', id: 't', name: 'f', input: {} }],
      stop_reason: 'tool_use',
    });
    expect(value.choices[0]?.message.content).toBeNull();
  });

  it.each([
    ['end_turn', 'stop'],
    ['stop_sequence', 'stop'],
    ['max_tokens', 'length'],
    ['tool_use', 'tool_calls'],
    [null, 'stop'],
    ['unknown_reason', 'stop'],
  ])('stop_reason %s → finish_reason %s', (from, to) => {
    const { value } = anthropicToOpenAi({ ...base, stop_reason: from as string | null });
    expect(value.choices[0]?.finish_reason).toBe(to);
  });

  it('cache_read 进 prompt_tokens_details，不折进 prompt_tokens', () => {
    const { value } = anthropicToOpenAi({
      ...base,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 60 },
    });
    // 折回逻辑在 api 层统一做，转换层保持上游原值
    expect(value.usage.prompt_tokens).toBe(100);
    expect(value.usage.prompt_tokens_details?.cached_tokens).toBe(60);
  });

  it('无 cache 时不输出 prompt_tokens_details（不留空对象）', () => {
    const { value } = anthropicToOpenAi(base);
    expect(value.usage.prompt_tokens_details).toBeUndefined();
  });

  it('未识别块类型进 notes 而不是静默丢', () => {
    const { notes } = anthropicToOpenAi({
      ...base,
      content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: 'hi' }],
    });
    expect(notes.some((n) => n.field.includes('thinking'))).toBe(true);
  });
});

describe('C. 流式事件映射', () => {
  const ctx = { id: 'x', model: 'm', created: 1 };

  it('text_delta → 带 content 的 chunk', () => {
    const c = anthropicEventToChunk(
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '你' } }, ctx
    );
    const choices = (c as { choices: Array<{ delta: Record<string, unknown> }> }).choices;
    expect(choices[0]?.delta.content).toBe('你');
  });

  it('input_json_delta → 带 arguments 的 chunk', () => {
    const c = anthropicEventToChunk(
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"a"' } }, ctx
    );
    const choices = (c as { choices: Array<{ delta: Record<string, unknown> }> }).choices;
    const tc = (choices[0]?.delta.tool_calls as Array<Record<string, unknown>>)[0];
    expect((tc?.function as Record<string, unknown>).arguments).toBe('{"a"');
  });

  it('content_block_start 的 tool_use → 首片带 name 的 chunk', () => {
    const c = anthropicEventToChunk(
      { type: 'content_block_start', content_block: { type: 'tool_use', id: 't1', name: 'f' } }, ctx
    );
    const choices = (c as { choices: Array<{ delta: Record<string, unknown> }> }).choices;
    const tc = (choices[0]?.delta.tool_calls as Array<Record<string, unknown>>)[0];
    expect((tc?.function as Record<string, unknown>).name).toBe('f');
    expect(tc?.id).toBe('t1');
  });

  it('message_delta 的 stop_reason → finish_reason', () => {
    const c = anthropicEventToChunk(
      { type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, ctx
    );
    const choices = (c as { choices: Array<{ finish_reason: string }> }).choices;
    expect(choices[0]?.finish_reason).toBe('length');
  });

  it('ping / message_start / message_stop 不产生 chunk（返回 null）', () => {
    expect(anthropicEventToChunk({ type: 'ping' }, ctx)).toBeNull();
    expect(anthropicEventToChunk({ type: 'message_start', message: {} }, ctx)).toBeNull();
    expect(anthropicEventToChunk({ type: 'message_stop' }, ctx)).toBeNull();
    expect(anthropicEventToChunk({ type: 'content_block_stop' }, ctx)).toBeNull();
  });
});
