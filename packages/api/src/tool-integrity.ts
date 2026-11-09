/**
 * tool_call 完整性校验（agent「做一半」的最后一个缺口）。
 *
 * ── 为什么要单独校验 ──
 * 上一轮（§16）用「预读提交」解决了**断流**导致的半截 tool_call。
 * 但还有一种失败它救不了：**流完整结束了，可上游给的 `arguments` 本身
 * 就是坏 JSON**。这种情况：
 *   - HTTP 200，SSE 正常收尾，客户端看不出任何异常；
 *   - agent 拿到 `tool_calls`，`JSON.parse(arguments)` 抛错，
 *     于是"工具调用失败"，表现为「做了一半就停了」。
 *
 * 实测真实上游的分片粒度（`deepseek-v4.1-flash` + `get_weather`）：
 * `{"city": "北京"}` 这一个 17 字节的 JSON 被切成 **10 片**逐字符下发。
 * 也就是说任何一片丢失/截断，拼出来的就是坏 JSON，而这一切发生在
 * 一个"看起来成功"的 200 流里。
 *
 * ── 设计原则：旁路观察，绝不改写 ──
 * 本模块只**观察**已经决定要发给客户端的 chunk，不做任何修改：
 *  - 它不缓冲、不改写、不延迟转发（预读已负责延迟）
 *  - 它在流结束时给出一个判定，调用方据此决定是否补发可重试的错误提示
 *
 * 为什么不在转发前拦截并修复：修不了。缺一片就是缺一片，
 * 猜不出上游原本要传什么。能做的只有「让错误清晰可见、且可重试」。
 */

/** 一个 tool_call 的累积状态（按协议各自的分组键归并）。 */
interface ToolCallSlot {
  /** OpenAI 的 `index`，Anthropic 的 `content_block.index`；缺省时用 0 */
  index: number;
  /** 函数名（只在首片出现，后续分片通常不带） */
  name: string | null;
  /** 拼接后的 arguments 原文（增量） */
  args: string;
  /** 该 tool_call 是否已见过收尾信号（OpenAI: finish_reason、Anthropic: content_block_stop） */
  closed: boolean;
  /** 分片计数，仅用于诊断 */
  fragments: number;
}

export interface ToolCallProblem {
  index: number;
  name: string | null;
  /** 机器可读的问题类型 */
  code: 'invalid_json' | 'empty_args' | 'missing_name' | 'unterminated';
  /** 给人看的说明，**不含完整参数体**（可能含用户数据） */
  message: string;
  /** 参数长度，便于判断是"完全没给"还是"传了一半" */
  argsBytes: number;
}

export interface ToolIntegrityReport {
  /** 本次流里出现过的 tool_call 数量 */
  total: number;
  /** 通过校验的数量 */
  ok: number;
  /** 有问题的明细；空数组表示全部正常 */
  problems: ToolCallProblem[];
}

/** 流式 tool_call 累积器。旁路观察，零副作用。 */
export class ToolCallIntegrity {
  private slots = new Map<number, ToolCallSlot>();
  /** 是否见过任何 tool_call 分片 */
  private sawAny = false;
  /**
   * 是否已经见过「tool_calls 收尾」。
   *
   * OpenAI 用 `finish_reason: "tool_calls"` 表示"工具调用这块结束了"。
   * 有了这个信号就可以**提前**校验，不必等到整条流结束 ——
   * 对 agent 来说早一点知道比晚一点好。
   */
  private sawFinish = false;

  /** 喂入一个已经确定要发给客户端的 data 块（原样 JSON 文本）。 */
  observe(jsonText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      // 非 JSON 块与 tool_call 无关，直接忽略（不能因此报错）
      return;
    }
    if (parsed === null || typeof parsed !== 'object') return;
    const obj = parsed as Record<string, unknown>;

    /* ── OpenAI 形态 ── */
    const choices = obj.choices;
    if (Array.isArray(choices)) {
      for (const c of choices) {
        if (c === null || typeof c !== 'object') continue;
        const choice = c as Record<string, unknown>;
        const delta = choice.delta as Record<string, unknown> | undefined;
        const tcs = delta?.tool_calls;
        if (Array.isArray(tcs)) {
          for (const raw of tcs) {
            if (raw === null || typeof raw !== 'object') continue;
            const tc = raw as Record<string, unknown>;
            const idx = typeof tc.index === 'number' ? tc.index : 0;
            const slot = this.slot(idx);
            slot.fragments += 1;
            this.sawAny = true;
            const fn = tc.function as Record<string, unknown> | undefined;
            if (typeof fn?.name === 'string' && fn.name.length > 0) slot.name = fn.name;
            if (typeof fn?.arguments === 'string') slot.args += fn.arguments;
          }
        }
        // 收尾信号：可能出现在不带 delta 的块里
        if (choice.finish_reason === 'tool_calls') this.sawFinish = true;
        if (typeof choice.finish_reason === 'string') {
          // 任何 finish_reason 都意味着这条流要收尾了，全部 slot 视为已结束
          for (const slot of this.slots.values()) slot.closed = true;
        }
      }
      return;
    }

    /* ── Anthropic 形态 ── */
    const type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'content_block_start') {
      const block = obj.content_block as Record<string, unknown> | undefined;
      if (block?.type === 'tool_use') {
        const idx = typeof obj.index === 'number' ? obj.index : 0;
        const slot = this.slot(idx);
        slot.fragments += 1;
        this.sawAny = true;
        if (typeof block.name === 'string') slot.name = block.name;
        // Anthropic 的 input 是对象而非字符串；空对象 {} 表示"还没开始传"
        const input = block.input;
        if (input !== null && typeof input === 'object' && Object.keys(input as object).length > 0) {
          slot.args += JSON.stringify(input);
        } else if (typeof input === 'string') {
          slot.args += input;
        }
      }
      return;
    }
    if (type === 'content_block_delta') {
      const delta = obj.delta as Record<string, unknown> | undefined;
      if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const idx = typeof obj.index === 'number' ? obj.index : 0;
        const slot = this.slot(idx);
        slot.fragments += 1;
        this.sawAny = true;
        slot.args += delta.partial_json;
      }
      return;
    }
    if (type === 'content_block_stop') {
      const idx = typeof obj.index === 'number' ? obj.index : 0;
      const slot = this.slots.get(idx);
      if (slot) slot.closed = true;
      return;
    }
    // 其他 Anthropic 事件（message_start / ping / message_delta）与 tool_call 无关
  }

  /** 是否出现过 tool_call 分片（没出现就不需要校验） */
  get hasToolCalls(): boolean {
    return this.sawAny;
  }

  /** 是否已见到收尾信号（可提前校验） */
  get canValidateEarly(): boolean {
    return this.sawFinish;
  }

  /**
   * 给出校验结论。
   *
   * 只在「出现过 tool_call」时才可能有 problems —— 纯文本回答永远返回空数组，
   * 这样调用方可以无条件调用，不必自己判断请求里有没有 tools。
   *
   * 注意：**未闭合的槽位也算问题**。上游在 `arguments` 传到一半时悄悄结束，
   * 拼出来是 `{"city": "北` 这种残缺 JSON，必须报出来而不是忽略。
   */
  report(): ToolIntegrityReport {
    const problems: ToolCallProblem[] = [];
    let ok = 0;

    for (const [index, slot] of [...this.slots.entries()].sort((a, b) => a[0] - b[0])) {
      const argsBytes = slot.args.length;

      if (slot.name === null) {
        problems.push({
          index,
          name: null,
          code: 'missing_name',
          message: 'tool call has no function name',
          argsBytes,
        });
        continue;
      }

      if (argsBytes === 0) {
        /**
         * 完全没给参数。
         *
         * 这不一定是错：无参函数（`get_time()`）的规范写法就是空字符串或 `{}`。
         * 所以只在**未闭合**时判定为问题（说明上游中途停了）；
         * 已闭合的空参数视为合法。
         */
        if (!slot.closed) {
          problems.push({
            index,
            name: slot.name,
            code: 'unterminated',
            message: 'tool call never closed and has no arguments',
            argsBytes,
          });
          continue;
        }
        ok += 1;
        continue;
      }

      try {
        const v = JSON.parse(slot.args);
        /**
         * 必须是对象。
         *
         * `{"a":1}` 合法；`123` / `"str"` / `[1,2]` 在 JSON 层面也合法，
         * 但 tool 调用的参数约定是对象 —— 一个裸数字很可能说明
         * 分片顺序错乱或上游拼错了。
         */
        if (v === null || typeof v !== 'object' || Array.isArray(v)) {
          problems.push({
            index,
            name: slot.name,
            code: 'invalid_json',
            message: 'tool call arguments parsed but is not a JSON object',
            argsBytes,
          });
          continue;
        }
        ok += 1;
      } catch (err) {
        problems.push({
          index,
          name: slot.name,
          code: slot.closed ? 'invalid_json' : 'unterminated',
          // 只带解析器的错误摘要，**不**把 args 原文写进日志（可能含用户数据）
          message: slot.closed
            ? `tool call arguments is not valid JSON: ${(err as Error).message.slice(0, 80)}`
            : 'tool call arguments truncated (stream ended before JSON completed)',
          argsBytes,
        });
      }
    }

    return { total: this.slots.size, ok, problems };
  }

  private slot(index: number): ToolCallSlot {
    let s = this.slots.get(index);
    if (!s) {
      s = { index, name: null, args: '', closed: false, fragments: 0 };
      this.slots.set(index, s);
    }
    return s;
  }
}

/**
 * 校验失败的对外错误体。
 *
 * 设计要点：`retryable: true`。
 * agent 侧看到这个标记就应该**重试整条请求**（而不是把半截 tool_call 喂给工具）。
 * 这与「上游 500」不同：那不是调用方的错，但也不是"重试就一定好"，
 * 而这里明确是"这次输出坏了，再要一遍大概率是好的"。
 */
export function toolIntegrityErrorBody(problems: ToolCallProblem[], traceId: string): {
  code: 'tool_call_invalid';
  message: string;
  trace_id: string;
  retryable: true;
  details: { problems: Array<Omit<ToolCallProblem, 'message'> & { message: string }> };
} {
  const names = problems.map((p) => p.name ?? `#${p.index}`).join(', ');
  return {
    code: 'tool_call_invalid',
    message: `upstream returned malformed tool call(s): ${names}. Retry the request.`,
    trace_id: traceId,
    retryable: true,
    details: { problems },
  };
}

/* ── 与 SSE writer 的粘合层 ───────────────────────────────── */

/**
 * 把完整性校验挂到一个已经建好的 writer 上，返回一个统一门面。
 *
 * 为什么做成"包装器"而不是让调用方手写 observe/report：
 * 主循环里每个 `writer.raw(x)` 都要同步 observe 一次，漏一个就会误判。
 * 包一层后调用方只写 `w.emit(x)`，不容易漏。
 *
 * 用法：
 * ```ts
 * const w = createGuard(writer, traceId);
 * w.emit(chunk);              // 转发 + 观察
 * ...
 * const verdict = w.finish();  // 收尾校验
 * if (!verdict.ok) writer.fail(verdict.errorBody);
 * ```
 */
export interface GuardedWriter {
  /** 转发一个上游 chunk 并同步观察 */
  emit(jsonText: string): void;
  /**
   * 结束并校验。
   *
   * - `ok: true`：没有 tool_call，或全部 tool_call 都合法 → 调用方正常 `writer.done()`
   * - `ok: false`：**已出现过坏 tool_call** → 调用方应发 `errorBody` 且**不要**发 `[DONE]`
   */
  finish():
    | { ok: true; report: ToolIntegrityReport }
    | { ok: false; report: ToolIntegrityReport; errorBody: ReturnType<typeof toolIntegrityErrorBody> };
}

export function createGuardedWriter(
  writer: { raw(jsonText: string): void },
  traceId: string,
): GuardedWriter {
  const guard = new ToolCallIntegrity();
  return {
    emit(jsonText: string) {
      writer.raw(jsonText);
      guard.observe(jsonText);
    },
    finish() {
      const report = guard.report();
      if (report.problems.length === 0) return { ok: true, report };
      return { ok: false, report, errorBody: toolIntegrityErrorBody(report.problems, traceId) };
    },
  };
}
