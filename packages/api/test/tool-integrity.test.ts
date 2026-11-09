/**
 * tool_call 完整性校验（agent「做一半」的最后一个缺口）。
 *
 * 背景：上一轮（§16 预读提交）解决了**断流**导致的半截 tool_call。
 * 但还有一种它救不了的失败：**流完整结束、HTTP 200，可上游给的
 * `arguments` 本身就是坏 JSON**。agent 拿到后 `JSON.parse` 抛错，
 * 表现为「做了一半就停了」，而在网关侧看起来一切正常。
 *
 * 实测（deepseek-v4.1-flash + get_weather）：
 * `{"city": "北京"}` 这一个 17 字节的 JSON 被切成 **10 片**逐字符下发。
 * 任何一片丢失/截断，拼出来就是坏 JSON。
 *
 * 本文件锁住三件事：
 *   1. 正常分片能正确拼回合法 JSON（不能误报）
 *   2. 各种坏法都能被识别（不能漏报）
 *   3. 纯文本回答不受影响（不能影响没有 tools 的请求）
 */
import { describe, it, expect } from 'vitest';
import {
  ToolCallIntegrity,
  toolIntegrityErrorBody,
  createGuardedWriter,
} from '../src/tool-integrity';

/** 构造一个 OpenAI 工具调用分片块 */
function openaiToolChunk(opts: {
  index?: number;
  name?: string;
  args?: string;
  finishReason?: string | null;
}): string {
  const fn: Record<string, unknown> = {};
  if (opts.name !== undefined) fn.name = opts.name;
  if (opts.args !== undefined) fn.arguments = opts.args;
  return JSON.stringify({
    choices: [{
      index: 0,
      delta: { tool_calls: [{ index: opts.index ?? 0, ...(opts.name ? { id: 'call_1', type: 'function' } : {}), function: fn }] },
      finish_reason: opts.finishReason ?? null,
    }],
  });
}

describe('A. OpenAI 分片累积', () => {
  it('真实分片形态能拼回合法 JSON（10 片，实测形态）', () => {
    const g = new ToolCallIntegrity();
    // 严格复刻实测的逐字符分片
    g.observe(openaiToolChunk({ name: 'get_weather', args: '' }));
    for (const piece of ['{', '"', 'city', '"', ':', ' ', '"', '北京', '"', '}']) {
      g.observe(openaiToolChunk({ args: piece }));
    }
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));

    const r = g.report();
    expect(r.problems).toHaveLength(0);
    expect(r.total).toBe(1);
    expect(r.ok).toBe(1);
  });

  it('多个 tool_call 按 index 分别累积', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ index: 0, name: 'a', args: '{"x":1}' }));
    g.observe(openaiToolChunk({ index: 1, name: 'b', args: '{"y":2}' }));
    const r = g.report();
    expect(r.total).toBe(2);
    expect(r.problems).toHaveLength(0);
  });

  it('无参函数（空字符串）且已收尾 → 合法', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'get_time', args: '' }));
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));
    expect(g.report().problems).toHaveLength(0);
  });
});

describe('B. 坏 tool_call 必须被识别', () => {
  it('arguments 截断（缺右括号）→ unterminated', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'f', args: '{"city": "北' }));
    const r = g.report();
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]?.code).toBe('unterminated');
    expect(r.problems[0]?.name).toBe('f');
  });

  it('arguments 语法错误但已收尾 → invalid_json', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'f', args: '{city: 北京}' })); // 键无引号
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));
    const r = g.report();
    expect(r.problems[0]?.code).toBe('invalid_json');
  });

  it('arguments 是裸数字（不是对象）→ invalid_json', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'f', args: '123' }));
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));
    const r = g.report();
    expect(r.problems[0]?.code).toBe('invalid_json');
    expect(r.problems[0]?.message).toContain('not a JSON object');
  });

  it('arguments 是数组（不是对象）→ invalid_json', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'f', args: '[1,2]' }));
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));
    expect(g.report().problems[0]?.code).toBe('invalid_json');
  });

  it('缺少函数名 → missing_name', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ args: '{"a":1}' }));
    g.observe(JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    }));
    const r = g.report();
    expect(r.problems[0]?.code).toBe('missing_name');
  });

  it('未收尾且完全无参数 → unterminated', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ name: 'f', args: '' }));
    expect(g.report().problems[0]?.code).toBe('unterminated');
  });

  it('多个坏 tool_call 全部报出（不能只报第一个）', () => {
    const g = new ToolCallIntegrity();
    g.observe(openaiToolChunk({ index: 0, name: 'a', args: '{"x":' }));
    g.observe(openaiToolChunk({ index: 1, name: 'b', args: '{"y":' }));
    const r = g.report();
    expect(r.problems).toHaveLength(2);
    expect(r.problems.map((p) => p.name)).toEqual(['a', 'b']);
  });
});

describe('C. Anthropic 形态', () => {
  const start = (name: string, index = 0) => JSON.stringify({
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id: 'toolu_1', name, input: {} },
  });
  const delta = (partial: string, index = 0) => JSON.stringify({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json: partial },
  });
  const stop = (index = 0) => JSON.stringify({ type: 'content_block_stop', index });

  it('input_json_delta 分片拼回合法 JSON', () => {
    const g = new ToolCallIntegrity();
    g.observe(start('get_weather'));
    for (const p of ['{"ci', 'ty": ', '"北京"', '}']) g.observe(delta(p));
    g.observe(stop());
    expect(g.report().problems).toHaveLength(0);
  });

  it('Anthropic 截断分片 → unterminated', () => {
    const g = new ToolCallIntegrity();
    g.observe(start('f'));
    g.observe(delta('{"ci'));
    const r = g.report();
    expect(r.problems[0]?.code).toBe('unterminated');
  });

  it('content_block_start 自带非空 input 时直接计入', () => {
    const g = new ToolCallIntegrity();
    g.observe(JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', name: 'f', input: { a: 1 } },
    }));
    g.observe(stop());
    expect(g.report().problems).toHaveLength(0);
  });

  it('与非 tool_use 的 content_block 无关（纯文本块被忽略）', () => {
    const g = new ToolCallIntegrity();
    g.observe(JSON.stringify({
      type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' },
    }));
    g.observe(JSON.stringify({
      type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' },
    }));
    expect(g.hasToolCalls).toBe(false);
    expect(g.report().problems).toHaveLength(0);
  });
});

describe('D. 不影响纯文本请求', () => {
  it('没有任何 tool_call 时 report 为空（调用方可无条件调用）', () => {
    const g = new ToolCallIntegrity();
    g.observe('{"choices":[{"delta":{"content":"你好"}}]}');
    g.observe('{"choices":[{"delta":{"content":"世界"}}]}');
    g.observe(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
    expect(g.hasToolCalls).toBe(false);
    expect(g.report()).toEqual({ total: 0, ok: 0, problems: [] });
  });

  it('非 JSON 块被安全忽略（不能让脏数据炸掉校验）', () => {
    const g = new ToolCallIntegrity();
    g.observe('not json');
    g.observe('');
    g.observe('null');
    expect(g.report().problems).toHaveLength(0);
  });

  it('心跳块不影响判定', () => {
    const g = new ToolCallIntegrity();
    g.observe('{"choices":null}');
    g.observe(openaiToolChunk({ name: 'f', args: '{"a":1}' }));
    g.observe(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    expect(g.report().problems).toHaveLength(0);
  });
});

describe('E. 错误体与粘合层', () => {
  it('错误体带 retryable: true（agent 应整条重发）', () => {
    const body = toolIntegrityErrorBody(
      [{ index: 0, name: 'f', code: 'unterminated', message: 'x', argsBytes: 5 }],
      'trace-1',
    );
    expect(body.code).toBe('tool_call_invalid');
    expect(body.retryable).toBe(true);
    expect(body.trace_id).toBe('trace-1');
    expect(body.details.problems).toHaveLength(1);
  });

  it('错误消息里带函数名，便于定位是哪个工具', () => {
    const body = toolIntegrityErrorBody(
      [{ index: 0, name: 'get_weather', code: 'invalid_json', message: 'x', argsBytes: 5 }],
      't',
    );
    expect(body.message).toContain('get_weather');
  });

  it('createGuardedWriter 同时转发与观察', () => {
    const emitted: string[] = [];
    const w = createGuardedWriter({ raw: (s: string) => emitted.push(s) }, 't');
    w.emit(openaiToolChunk({ name: 'f', args: '{"a":1}' }));
    w.emit(JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
    // 转发不受影响：两块都发出去了
    expect(emitted).toHaveLength(2);
    expect(w.finish().ok).toBe(true);
  });

  it('createGuardedWriter 在坏 tool_call 时返回 errorBody', () => {
    const w = createGuardedWriter({ raw: () => {} }, 'trace-x');
    w.emit(openaiToolChunk({ name: 'f', args: '{"a"' }));
    const v = w.finish();
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.errorBody.code).toBe('tool_call_invalid');
      expect(v.errorBody.trace_id).toBe('trace-x');
    }
  });
});
