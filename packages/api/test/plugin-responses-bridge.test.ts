/**
 * Responses 通道桥接（D-58）。
 *
 * 桥接的价值全在"一次覆盖四条投递路径"：它包在 fetch 层，OpenAI 与
 * Anthropic、流式与非流式全走同一条。所以这里不测路由，只测这层
 * 对**请求/响应的改写是否成立**，以及"不该动的时候一个字节都不动"。
 *
 * 最贵的错是误伤：把一条正常 chat 通道改写成 Responses 会让它全挂，
 * 而开关在配置里 —— 所以"没点名就不包装"必须有用例钉住。
 */
import { describe, expect, it } from 'vitest';
import { bindResponsesChannel, toResponsesUrl } from '../src/plugin-responses-bridge';

describe('toResponsesUrl：只换最后一段', () => {
  it('带前缀的 baseURL 要保留前缀', () => {
    expect(toResponsesUrl('https://gw.example/model-gateway/v1/chat/completions')).toBe(
      'https://gw.example/model-gateway/v1/responses',
    );
  });

  it('普通 /v1 形态', () => {
    expect(toResponsesUrl('https://api.example/v1/chat/completions')).toBe('https://api.example/v1/responses');
  });

  it('不是 chat 端点就原样返回（改反而是错）', () => {
    const other = 'https://api.example/v1/messages';
    expect(toResponsesUrl(other)).toBe(other);
  });

  it('非 URL 字符串原样返回，不抛', () => {
    expect(toResponsesUrl('not-a-url')).toBe('not-a-url');
  });
});

/** 造一个记录调用的假 fetch */
function recorder(payload: unknown, init?: { stream?: boolean }) {
  const calls: Array<{ url: string; body: unknown; headers: Headers }> = [];
  const fake = (async (input: string | URL | Request, i?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    /* body 可能不是 JSON（有用例专测这一点），解析失败就原样记下 */
    let body: unknown = null;
    if (typeof i?.body === 'string') {
      try {
        body = JSON.parse(i.body);
      } catch {
        body = i.body;
      }
    }
    calls.push({ url, body, headers: new Headers(i?.headers) });
    if (init?.stream) {
      /* 模拟 Responses 的命名事件流 */
      const lines = [
        { type: 'response.created' },
        { type: 'response.output_text.delta', delta: '你' },
        { type: 'response.output_text.delta', delta: '好' },
        { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 1, output_tokens: 2 } } },
      ];
      const text = lines.map((l) => `event: x\ndata: ${JSON.stringify(l)}\n\n`).join('');
      return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fake, calls };
}

describe('bindResponsesChannel：非流式', () => {
  it('请求体被转成 Responses，响应被转回 chatcmpl', async () => {
    const { fake, calls } = recorder({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: '答案' }] }],
      usage: { input_tokens: 7, output_tokens: 2 },
    });
    const bound = bindResponsesChannel(fake);

    const res = await bound('https://gw.example/model-gateway/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer k' },
      body: JSON.stringify({
        model: 'spark-x2.6',
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hi' },
        ],
        max_tokens: 64,
      }),
    });

    /* 发出去的是 /responses，且 body 已转形 */
    expect(calls[0].url).toBe('https://gw.example/model-gateway/v1/responses');
    expect(calls[0].body).toMatchObject({ model: 'spark-x2.6', instructions: 'sys', max_output_tokens: 64 });
    expect(calls[0].body).not.toHaveProperty('messages');
    /* 鉴权头必须保留 —— 转换不该把 key 弄丢 */
    expect(calls[0].headers.get('authorization')).toBe('Bearer k');

    const json = (await res.json()) as Record<string, unknown>;
    const choice = (json.choices as Array<Record<string, unknown>>)[0];
    expect((choice.message as Record<string, unknown>).content).toBe('答案');
    expect(json.object).toBe('chat.completion');
  });

  it('上游已经是 chatcmpl 形状就不再二次转换', async () => {
    const already = {
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: '原样' }, finish_reason: 'stop' }],
    };
    const { fake } = recorder(already);
    const res = await bindResponsesChannel(fake)(
      'https://gw.example/v1/chat/completions',
      { method: 'POST', body: JSON.stringify({ model: 'm', messages: [] }) },
    );
    const json = (await res.json()) as Record<string, unknown>;
    expect(json).toEqual(already);
  });

  it('上游非 2xx 原样透传（状态码决定重试与熔断，不能被吃掉）', async () => {
    const err = new Response(JSON.stringify({ error: 'bad' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
    const bound = bindResponsesChannel((async () => err) as unknown as typeof fetch);
    const res = await bound('https://gw.example/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [] }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'bad' });
  });

  it('body 不是 JSON 时不转换，仍然走 /responses（URL 该改的还是要改）', async () => {
    const { fake, calls } = recorder({ status: 'completed', output: [] });
    await bindResponsesChannel(fake)('https://gw.example/v1/chat/completions', {
      method: 'POST',
      body: 'not json',
    });
    expect(calls[0].url).toBe('https://gw.example/v1/responses');
  });

  it('Request 形态原样透传（不重建 body 流）', async () => {
    const { fake, calls } = recorder({ status: 'completed', output: [] });
    const req = new Request('https://gw.example/v1/chat/completions', { method: 'POST', body: '{}' });
    await bindResponsesChannel(fake)(req);
    /* 透传时 URL 不会被改写 */
    expect(calls[0].url).toBe('https://gw.example/v1/chat/completions');
  });
});

describe('bindResponsesChannel：流式', () => {
  it('Responses 事件流被改写成 chatcmpl SSE，并以 [DONE] 收尾', async () => {
    const { fake } = recorder(null, { stream: true });
    const res = await bindResponsesChannel(fake)('https://gw.example/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });

    const text = await res.text();
    const frames = text
      .split('\n\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => (s.startsWith('data:') ? s.slice(5).trim() : s));

    /* 最后必须是 [DONE]，否则部分 SDK 会一直等 */
    expect(frames[frames.length - 1]).toBe('[DONE]');

    const objs = frames.slice(0, -1).map((f) => JSON.parse(f) as Record<string, unknown>);
    expect(objs.every((o) => o.object === 'chat.completion.chunk')).toBe(true);
    const deltas = objs.map(
      (o) => (o.choices as Array<Record<string, unknown>>)[0].delta as Record<string, unknown>,
    );
    expect(deltas[0]).toMatchObject({ role: 'assistant' });
    const textOut = deltas.map((d) => (typeof d.content === 'string' ? d.content : '')).join('');
    expect(textOut).toBe('你好');
    /* usage 挂在最后一帧 */
    expect(objs[objs.length - 1].usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
  });

  it('content-type 改成 SSE，且不残留错误的 content-length', async () => {
    const { fake } = recorder(null, { stream: true });
    const res = await bindResponsesChannel(fake)('https://gw.example/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'm', messages: [], stream: true }),
    });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('content-length')).toBeNull();
  });
});
