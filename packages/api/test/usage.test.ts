/**
 * 用量解析：非流式 `normalizeUsage` 与流式累积器（D-54）。
 *
 * ── 这一组的存在理由 ──
 * 日志页上的 token 长期恒为 0。根因不是解析算错，而是**从来没被调用**：
 * 流式路径的 `safeLog` 压根没传 `usage`，`safeLog` 便用了默认全 0。
 *
 * 所以这里除了测解析本身，更要测"流式那种分散的 usage 能不能拼起来"。
 * 各上游放 usage 的位置不一样，这是最容易漏的一环：
 *   · OpenAI：最后一个 choices 为空的块里带 `usage`
 *   · Anthropic：`message_start` 给 input、`message_delta` 给 output，**分两次**
 */
import { describe, it, expect } from 'vitest';
import { normalizeUsage, createUsageAccumulator } from '../src/usage';

describe('A. normalizeUsage：非流式响应体', () => {
  it('标准 OpenAI 口径：prompt / completion 直接取用', () => {
    const u = normalizeUsage({
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    });
    expect(u).toEqual({ input: 120, output: 45, cached: 0, mode: 'native' });
  });

  it('没有 usage 时 mode 为 unknown（而不是伪装成 0 消耗）', () => {
    /**
     * 「0 token」与「不知道用了多少」是两件事。用 `unknown` 明说，
     * 才能让看板区分"这条没算出来"和"这条真的没用"。
     */
    expect(normalizeUsage({}).mode).toBe('unknown');
    expect(normalizeUsage(null).mode).toBe('unknown');
  });

  it('cached 已含在 prompt 里时不重复加', () => {
    const u = normalizeUsage({
      usage: { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 30 } },
    });
    expect(u.input).toBe(100);
    expect(u.cached).toBe(30);
  });

  it('cached 单独上报（大于 prompt）时折回总量', () => {
    /**
     * 少数兼容供应商把 cached 与 prompt 分开报。此时 `cached > prompt`
     * 是唯一可靠的判据 —— 靠猜哪家是哪种口径必然出错。
     */
    const u = normalizeUsage({
      usage: { prompt_tokens: 20, completion_tokens: 5, cache_read_input_tokens: 80 },
    });
    expect(u.input).toBe(100);
    expect(u.cached).toBe(80);
  });
});

describe('B. 流式累积器：usage 分散在多个 chunk 里', () => {
  it('OpenAI 形态：正文块没有 usage，最后一块才给', () => {
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ choices: [{ delta: { content: '你' } }] }));
    acc.feed(JSON.stringify({ choices: [{ delta: { content: '好' } }] }));
    acc.feed(JSON.stringify({ choices: [], usage: { prompt_tokens: 88, completion_tokens: 12 } }));

    expect(acc.result()).toEqual({ input: 88, output: 12, cached: 0, mode: 'native' });
  });

  it('Anthropic 形态：input 与 output 分两次上报，必须合并', () => {
    /**
     * ── 这条是累积器为什么不能"取最后一个"的直接理由 ──
     * `message_delta` 只带 output_tokens，若用后者覆盖前者，
     * input 会变成 0，而输入往往才是 token 的大头。
     */
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 1500 } } }));
    acc.feed(JSON.stringify({ type: 'content_block_delta', delta: { text: 'x' } }));
    acc.feed(JSON.stringify({ type: 'message_delta', usage: { output_tokens: 300 } }));

    const r = acc.result();
    expect(r.input).toBe(1500);
    expect(r.output).toBe(300);
  });

  it('真实上游形态：正文块带 reasoning、末尾 choices 为空的纯 usage 块', () => {
    /**
     * ── 这条来自生产环境的真实报文 ──
     *
     * 修好采集后实测抓到的一条（DeepSeek 系）：
     *
     *   {"choices":[{"delta":{"reasoning_content":"…"}}],"usage":{"reasoning_tokens":16,…}}
     *   {"choices":[],"usage":{"prompt_tokens":33,"completion_tokens":16,…}}
     *
     * 两个特点都不是人造的：
     *  · 中间块把 `reasoning_tokens` 塞在 `usage` 里，但**没有**
     *    prompt/completion —— 它是个"部分 usage"。若实现是"见到 usage
     *    就按整块覆盖"，这一步会把 input 刷成 0。
     *  · 末尾块 `choices` 是空数组，`classifyChunk` 会判成 filler，
     *    但真正的统计在它里面 —— 累积器必须独立于内容分类去读。
     *
     * 用合成报文测不出这两点，所以直接把线上抓到的形状钉进来。
     */
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ choices: [{ delta: { reasoning_content: '思考' } }], usage: { reasoning_tokens: 16, points_consumed: 1 } }));
    acc.feed(JSON.stringify({ choices: [{ delta: { content: '好' } }] }));
    acc.feed(JSON.stringify({ choices: [], usage: { prompt_tokens: 33, completion_tokens: 16, total_tokens: 49, prompt_tokens_details: {} } }));

    expect(acc.result()).toEqual({ input: 33, output: 16, cached: 0, mode: 'native' });
  });

  it('部分 usage 块（只有 output）不得把已收到的 input 刷成 0', () => {
    /**
     * ── 这条专测"取最大"这唯一一道防线 ──
     *
     * 上一条真实形态用例其实被 `mode: 'unknown'` 的早退一并救活了：
     * 那个部分块只有 `reasoning_tokens`，`normalizeUsage` 判定为
     * unknown 直接跳过，所以"覆盖"变异在它上面也能通过。
     *
     * 要真正隔离"取最大"，部分块必须**含一个可识别字段**：
     *   先给 prompt_tokens=100（input 有值）
     *   再给只含 completion_tokens 的块（input 算出 0）
     * 若实现是"最后覆盖"，input 会从 100 掉到 0。
     *
     * 这是真实存在的形状：某些兼容层在流中途发
     * `{"usage":{"completion_tokens":N}}` 报进度。
     */
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } }));
    acc.feed(JSON.stringify({ choices: [], usage: { completion_tokens: 9 } }));

    const r = acc.result();
    expect(r.input).toBe(100);
    expect(r.output).toBe(9);
  });

  it('空 usage 块不把已有值刷成 0', () => {
    /**
     * OpenAI 的流式里 `usage: {}` 很常见（每个块都带这个键但没填）。
     * 若按"最后一个 usage 说了算"，前面收到的真值会被抹平。
     */
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ usage: { prompt_tokens: 10, completion_tokens: 4 } }));
    acc.feed(JSON.stringify({ usage: {} }));

    expect(acc.result().input).toBe(10);
    expect(acc.result().output).toBe(4);
  });

  it('从未见到 usage 时为 unknown，不是 native 的 0', () => {
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }));
    expect(acc.result().mode).toBe('unknown');
  });

  it('脏行（非 JSON）不影响累计，也不抛错', () => {
    /**
     * 上游偶尔会塞非 JSON 的心跳/注释行。累积器在数据面热路径上，
     * 抛一次异常就等于整条请求的日志丢了 —— 必须静默跳过。
     */
    const acc = createUsageAccumulator();
    acc.feed('not json at all');
    acc.feed(JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    acc.feed('{"broken":');

    expect(acc.result().input).toBe(7);
    expect(acc.result().output).toBe(3);
  });

  it('多个块都带 usage 时取最大（计数单调递增，不会被中途的小值回退）', () => {
    const acc = createUsageAccumulator();
    acc.feed(JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    acc.feed(JSON.stringify({ usage: { prompt_tokens: 50, completion_tokens: 40 } }));
    expect(acc.result().output).toBe(40);
  });
});
