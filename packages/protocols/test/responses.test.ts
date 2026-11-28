/**
 * Responses ⇄ Chat 转换与桥接（D-58）。
 *
 * 这层的风险不是"不支持"，而是**静默丢字段**：一个被吃掉的 tool_call
 * 会让 agent 突然不再调用工具，而日志里一切正常。所以用例主要钉两件事：
 *   ① 该转过去的字段真的过去了（tools / tool_choice / 工具结果 / 图片）
 *   ② 不该转的不要凭空造（没有 system 就不能硬塞 instructions）
 */
import { describe, expect, it } from 'vitest';
import {
  chatToResponsesRequest,
  isResponsesChannel,
  responsesEventToChatChunks,
  responsesToChatResponse,
} from '../src/responses';

describe('chatToResponsesRequest：请求方向', () => {
  it('messages → input，system 提到顶层 instructions', () => {
    const { body } = chatToResponsesRequest({
      model: 'spark-x2.6',
      messages: [
        { role: 'system', content: '你是助手' },
        { role: 'user', content: '你好' },
      ],
    });
    expect(body.model).toBe('spark-x2.6');
    expect(body.instructions).toBe('你是助手');
    const input = body.input as Array<Record<string, unknown>>;
    expect(input).toHaveLength(1);
    expect(input[0]).toMatchObject({ type: 'message', role: 'user' });
    expect((input[0].content as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'input_text',
      text: '你好',
    });
  });

  it('max_tokens → max_output_tokens（也认 max_completion_tokens）', () => {
    expect(chatToResponsesRequest({ model: 'm', messages: [], max_tokens: 100 }).body.max_output_tokens).toBe(100);
    expect(
      chatToResponsesRequest({ model: 'm', messages: [], max_completion_tokens: 50 }).body.max_output_tokens,
    ).toBe(50);
    /* 未给上限就不该凭空塞一个 —— 让上游用默认 */
    expect(chatToResponsesRequest({ model: 'm', messages: [] }).body).not.toHaveProperty('max_output_tokens');
  });

  it('tools 拍平成 Responses 的扁平形状（不保留嵌套 function）', () => {
    const { body } = chatToResponsesRequest({
      model: 'm',
      messages: [],
      tools: [
        {
          type: 'function',
          function: { name: 'get_weather', description: '查天气', parameters: { type: 'object' } },
        },
      ],
    });
    const tools = body.tools as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toEqual({
      type: 'function',
      name: 'get_weather',
      description: '查天气',
      parameters: { type: 'object' },
    });
    expect(tools[0]).not.toHaveProperty('function');
  });

  it('tool_choice 的字符串与具名两态都要转对', () => {
    expect(chatToResponsesRequest({ model: 'm', messages: [], tool_choice: 'auto' }).body.tool_choice).toBe('auto');
    expect(
      chatToResponsesRequest({
        model: 'm',
        messages: [],
        tool_choice: { type: 'function', function: { name: 'f' } },
      }).body.tool_choice,
    ).toEqual({ type: 'function', name: 'f' });
  });

  it('role:tool 消息 → function_call_output（靠 call_id 关联）', () => {
    const { body } = chatToResponsesRequest({
      model: 'm',
      messages: [{ role: 'tool', tool_call_id: 'call_1', content: '{"t":25}' }],
    });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({ type: 'function_call_output', call_id: 'call_1', output: '{"t":25}' });
  });

  it('assistant 的 tool_calls → function_call 项', () => {
    const { body } = chatToResponsesRequest({
      model: 'm',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }],
        },
      ],
    });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({
      type: 'function_call',
      call_id: 'call_1',
      name: 'f',
      arguments: '{"a":1}',
    });
  });

  it('image_url 块 → input_image', () => {
    const { body } = chatToResponsesRequest({
      model: 'm',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '看图' },
            { type: 'image_url', image_url: { url: 'https://x/y.png', detail: 'high' } },
          ],
        },
      ],
    });
    const parts = (body.input as Array<Record<string, unknown>>)[0].content as Array<Record<string, unknown>>;
    expect(parts[1]).toEqual({ type: 'input_image', image_url: 'https://x/y.png', detail: 'high' });
  });

  it('stream:true 透传；stream 为假时不写该字段', () => {
    expect(chatToResponsesRequest({ model: 'm', messages: [], stream: true }).stream).toBe(true);
    expect(chatToResponsesRequest({ model: 'm', messages: [] }).body).not.toHaveProperty('stream');
  });
});

describe('responsesToChatResponse：非流式响应方向', () => {
  it('output_text → choices[0].message.content，usage 换算', () => {
    const chat = responsesToChatResponse(
      {
        id: 'resp_1',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }],
        usage: { input_tokens: 10, output_tokens: 3 },
      },
      'spark-x2.6',
    );
    const choice = (chat.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe('stop');
    expect((choice.message as Record<string, unknown>).content).toBe('你好');
    expect(chat.usage).toEqual({ prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 });
    expect(chat.model).toBe('spark-x2.6');
  });

  it('function_call → tool_calls，finish_reason 为 tool_calls', () => {
    const chat = responsesToChatResponse(
      {
        status: 'completed',
        output: [{ type: 'function_call', call_id: 'c1', name: 'f', arguments: '{"a":1}' }],
      },
      'm',
    );
    const choice = (chat.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe('tool_calls');
    expect((choice.message as Record<string, unknown>).tool_calls).toEqual([
      { id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
    ]);
  });

  it('被截断必须映射成 length，不能当成正常结束', () => {
    const chat = responsesToChatResponse(
      { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [] },
      'm',
    );
    expect((chat.choices as Array<Record<string, unknown>>)[0].finish_reason).toBe('length');
  });

  it('reasoning 项不塞进 content（避免改变语义）', () => {
    const chat = responsesToChatResponse(
      {
        status: 'completed',
        output: [
          { type: 'reasoning', summary: [{ type: 'summary_text', text: '思考中' }] },
          { type: 'message', content: [{ type: 'output_text', text: '答案' }] },
        ],
      },
      'm',
    );
    expect((chat.choices as Array<Record<string, unknown>>)[0].message).toMatchObject({ content: '答案' });
  });
});

describe('responsesEventToChatChunks：流式', () => {
  const st = () => ({ id: 'c1', created: 1, model: 'm', started: false });

  it('首帧带 role，文本增量逐条转', () => {
    const s = st();
    const first = responsesEventToChatChunks({ type: 'response.created' }, s);
    expect((first[0].choices as Array<Record<string, unknown>>)[0].delta).toMatchObject({ role: 'assistant' });

    const delta = responsesEventToChatChunks({ type: 'response.output_text.delta', delta: '你' }, s);
    expect((delta[0].choices as Array<Record<string, unknown>>)[0].delta).toEqual({ content: '你' });
  });

  it('工具调用：added 给名字，arguments.delta 给参数片段', () => {
    const s = st();
    /* 先消费掉 role 首帧，让后续断言聚焦在工具帧上 */
    responsesEventToChatChunks({ type: 'response.created' }, s);

    const added = responsesEventToChatChunks(
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', call_id: 'c1', name: 'f' },
      },
      s,
    );
    const tc0 = ((added[0].choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>)
      .tool_calls as Array<Record<string, unknown>>;
    expect(tc0[0]).toMatchObject({ id: 'c1', function: { name: 'f', arguments: '' } });

    const arg = responsesEventToChatChunks(
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a"' },
      s,
    );
    const tc1 = ((arg[0].choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>)
      .tool_calls as Array<Record<string, unknown>>;
    expect(tc1[0]).toMatchObject({ index: 0, function: { arguments: '{"a"' } });
  });

  it('首帧 role 与工具帧共存时不能互相顶掉（同一事件里 role 在前）', () => {
    const out = responsesEventToChatChunks(
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'function_call', call_id: 'c9', name: 'g' },
      },
      st(),
    );
    /* 两帧都要有：role 帧 + 工具帧。少任何一个客户端都会错位 */
    expect(out).toHaveLength(2);
    const deltas = out.map(
      (o) => ((o.choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>),
    );
    expect(deltas[0]).toMatchObject({ role: 'assistant' });
    expect(deltas[1].tool_calls).toBeTruthy();
  });

  it('completed 产出带 finish_reason 的收尾帧，usage 挂在最后一帧', () => {
    const s = st();
    const out = responsesEventToChatChunks(
      { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 2 } } },
      s,
    );
    const last = out[out.length - 1];
    expect((last.choices as Array<Record<string, unknown>>)[0].finish_reason).toBe('stop');
    expect(last.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  });

  it('错误事件必须抛，不能悄悄结束流', () => {
    expect(() =>
      responsesEventToChatChunks({ type: 'response.failed', response: { error: { message: 'boom' } } }, st()),
    ).toThrow(/boom/);
  });
});

describe('isResponsesChannel：只认显式点名', () => {
  it('未点名一律 false（默认行为不改变）', () => {
    expect(isResponsesChannel('astudio', new Set())).toBe(false);
    expect(isResponsesChannel('autoclaw', new Set(['astudio']))).toBe(false);
  });

  it('点名才 true', () => {
    expect(isResponsesChannel('astudio', new Set(['astudio']))).toBe(true);
  });
});
