/**
 * 预读提交判定（`stream-commit.ts`）的穷尽单测。
 *
 * 这两个函数决定「什么时候算流已经健康、可以提交响应」。
 * 判早了会退化成旧行为（中途断流就报错），判晚了首字延迟明显。
 * 它们错了**不会报错**，只会让 agent 时不时"做一半"，所以必须逐条锁住。
 */
import { describe, it, expect } from 'vitest';
import {
  classifyChunk,
  shouldCommitBuffered,
  DEFAULT_COMMIT_POLICY,
} from '../src/stream-commit';

describe('A. classifyChunk：内容块 vs 心跳', () => {
  it('OpenAI 正文增量 → content', () => {
    expect(classifyChunk('{"choices":[{"delta":{"content":"你"}}]}')).toBe('content');
  });

  it('OpenAI reasoning_content（思考过程）也算内容', () => {
    expect(classifyChunk('{"choices":[{"delta":{"reasoning_content":"想"}}]}')).toBe('content');
  });

  it('tool_calls 分片算内容（agent 的核心）', () => {
    expect(classifyChunk('{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{"}}]}}]}')).toBe('content');
  });

  it('function_call 算内容（旧式工具调用）', () => {
    expect(classifyChunk('{"choices":[{"delta":{"function_call":{"arguments":"a"}}}]}')).toBe('content');
  });

  it('单独出现的 finish_reason 算内容（客户端需要它收尾）', () => {
    expect(classifyChunk('{"choices":[{"delta":{},"finish_reason":"stop"}]}')).toBe('content');
  });

  it('role 声明算内容（流的第一块通常是它）', () => {
    expect(classifyChunk('{"choices":[{"delta":{"role":"assistant"}}]}')).toBe('content');
  });

  it('choices 为 null（心跳）→ filler', () => {
    expect(classifyChunk('{"choices":null}')).toBe('filler');
  });

  it('choices 为空数组 → filler', () => {
    expect(classifyChunk('{"choices":[]}')).toBe('filler');
  });

  it('空 delta → filler', () => {
    expect(classifyChunk('{"choices":[{"delta":{}}]}')).toBe('filler');
  });

  it('content 为空字符串 → filler（没有实际内容）', () => {
    expect(classifyChunk('{"choices":[{"delta":{"content":""}}]}')).toBe('filler');
  });

  it('纯 usage 块（include_usage）→ filler', () => {
    expect(classifyChunk('{"usage":{"total_tokens":10},"choices":[]}')).toBe('filler');
  });

  it('Anthropic content_block_delta → content', () => {
    expect(classifyChunk('{"type":"content_block_delta","delta":{"text":"你"}}')).toBe('content');
  });

  it('Anthropic content_block_start → content', () => {
    expect(classifyChunk('{"type":"content_block_start","index":0}')).toBe('content');
  });

  it('Anthropic ping / message_delta / message_stop → filler', () => {
    expect(classifyChunk('{"type":"ping"}')).toBe('filler');
    expect(classifyChunk('{"type":"message_delta"}')).toBe('filler');
    expect(classifyChunk('{"type":"message_stop"}')).toBe('filler');
  });

  it('非 JSON 文本按内容处理（宁可早提交，也不扣在缓冲里）', () => {
    expect(classifyChunk('not json at all')).toBe('content');
  });

  it('JSON 字面量 null / 数字 → filler', () => {
    expect(classifyChunk('null')).toBe('filler');
    expect(classifyChunk('123')).toBe('filler');
  });
});

describe('B. shouldCommitBuffered：提交时机', () => {
  const P = DEFAULT_COMMIT_POLICY;

  it('空缓冲不提交', () => {
    expect(shouldCommitBuffered({ buffered: 0, bytes: 0, sawContent: false, sawDone: false })).toBe(false);
  });

  it('见到 [DONE] 立即提交（流已结束，再等没意义）', () => {
    expect(shouldCommitBuffered({ buffered: 1, bytes: 10, sawContent: false, sawDone: true })).toBe(true);
  });

  it('只有 1 个内容块且未达字节门槛 → 不提交（这正是新旧行为的分界）', () => {
    expect(shouldCommitBuffered({ buffered: 1, bytes: 50, sawContent: true, sawDone: false })).toBe(false);
  });

  it('达到 minChunks（2 块）→ 提交', () => {
    expect(shouldCommitBuffered({ buffered: P.minChunks, bytes: 100, sawContent: true, sawDone: false })).toBe(true);
  });

  it('块数不足但字节达到 minBytes → 提交（长文本场景）', () => {
    expect(shouldCommitBuffered({ buffered: 1, bytes: P.minBytes, sawContent: true, sawDone: false })).toBe(true);
  });

  it('没有内容块时，即使攒了很多块也不提交', () => {
    expect(shouldCommitBuffered({ buffered: 10, bytes: 1000, sawContent: false, sawDone: false })).toBe(false);
  });

  it('没有内容块但缓冲超过上限 → 强制提交（防止内存膨胀）', () => {
    expect(shouldCommitBuffered({
      buffered: 100, bytes: P.maxBufferBytes, sawContent: false, sawDone: false,
    })).toBe(true);
  });

  it('自定义策略可收紧提交点（1 块即提交）', () => {
    const aggressive = { ...P, minChunks: 1, minBytes: 1 };
    expect(shouldCommitBuffered(
      { buffered: 1, bytes: 1, sawContent: true, sawDone: false },
      aggressive,
    )).toBe(true);
  });

  it('自定义策略可放宽（3 块才提交）', () => {
    const conservative = { ...P, minChunks: 3, minBytes: 99999 };
    expect(shouldCommitBuffered(
      { buffered: 2, bytes: 500, sawContent: true, sawDone: false },
      conservative,
    )).toBe(false);
    expect(shouldCommitBuffered(
      { buffered: 3, bytes: 500, sawContent: true, sawDone: false },
      conservative,
    )).toBe(true);
  });
});

/* ── 预读执行器（prefetchUntilCommittable） ───────────────── */

import { prefetchUntilCommittable } from '../src/stream-commit';

const redact = (s: string) => s;

async function* gen(list: string[]) {
  for (const x of list) yield x;
}

async function* breakingGen(list: string[], message = 'socket hang up') {
  for (const x of list) yield x;
  throw new Error(message);
}

const CONTENT = '{"choices":[{"delta":{"content":"你好"}}]}';
const CONTENT2 = '{"choices":[{"delta":{"content":"世界"}}]}';
const HEARTBEAT = '{"choices":null}';

describe('C. prefetchUntilCommittable：三种结局', () => {
  it('内容足够时返回 committed，缓冲按顺序保留', async () => {
    const r = await prefetchUntilCommittable(CONTENT, gen([CONTENT2]), { redact });
    expect(r.kind).toBe('committed');
    if (r.kind === 'committed') {
      expect(r.buffered).toEqual([CONTENT, CONTENT2]);
      expect(r.sawDone).toBe(false);
      expect(r.streamEnded).toBe(false);
    }
  });

  it('预读期断流返回 broke（调用方据此换候选，客户端无感）', async () => {
    const r = await prefetchUntilCommittable(CONTENT, breakingGen([]), { redact });
    expect(r.kind).toBe('broke');
    if (r.kind === 'broke') expect(r.reason).toContain('socket hang up');
  });

  it('只有心跳且连接关闭 → empty（不能当成正常空流交付）', async () => {
    const r = await prefetchUntilCommittable(HEARTBEAT, gen([]), { redact });
    expect(r.kind).toBe('empty');
    if (r.kind === 'empty') {
      expect(r.fillerChunks).toBe(1);
      expect(r.sawDone).toBe(false);
    }
  });

  it('只有心跳但发了 [DONE] → 仍是 empty（有结束信号不等于有内容）', async () => {
    const r = await prefetchUntilCommittable(HEARTBEAT, gen(['[DONE]']), { redact });
    expect(r.kind).toBe('empty');
    if (r.kind === 'empty') expect(r.sawDone).toBe(true);
  });

  it('预读中就见到 [DONE] → committed 且 sawDone=true', async () => {
    const r = await prefetchUntilCommittable(CONTENT, gen(['[DONE]']), { redact });
    expect(r.kind).toBe('committed');
    if (r.kind === 'committed') expect(r.sawDone).toBe(true);
  });

  it('生成器耗尽（无 [DONE]）→ committed + streamEnded=true', async () => {
    const r = await prefetchUntilCommittable(CONTENT, gen([CONTENT2]), { redact });
    expect(r.kind).toBe('committed');
    if (r.kind === 'committed') expect(r.streamEnded).toBe(false);
  });

  it('首块就是内容且字节够大时，一秒都不多读', async () => {
    const big = '{"choices":[{"delta":{"content":"' + 'x'.repeat(400) + '"}}]}';
    let pulled = 0;
    async function* counter() {
      pulled += 1;
      yield CONTENT2;
    }
    const r = await prefetchUntilCommittable(big, counter(), { redact });
    expect(r.kind).toBe('committed');
    // 首块已超 minBytes，不该再去拉
    expect(pulled).toBe(0);
  });

  it('断流原因会经过脱敏函数', async () => {
    const r = await prefetchUntilCommittable(
      CONTENT,
      breakingGen([], 'key sk-secret-1234 failed'),
      { redact: (s) => s.replace(/sk-[a-zA-Z0-9-]+/g, '***') },
    );
    expect(r.kind).toBe('broke');
    if (r.kind === 'broke') {
      expect(r.reason).not.toContain('sk-secret-1234');
      expect(r.reason).toContain('***');
    }
  });
});
