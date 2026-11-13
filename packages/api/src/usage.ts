/**
 * usage 归一化（FR-17）。
 *
 * OpenAI 把缓存命中放在 `prompt_tokens_details.cached_tokens`，
 * 部分供应商放在顶层 `cached_tokens`，还有的把它**单独报**而不含在 prompt_tokens 里。
 * 三种口径混在一起会让「缓存命中率 > 100%」—— 这正是旧系统踩过的坑。
 *
 * 本函数统一约定：`input` 含 cached，且 `cached ≤ input`。
 *
 * 为什么单独成文件：它是纯数据整形，与路由装配无关。
 * 放在 chat-routes 里会随路由一起膨胀，而这类口径函数恰恰是最需要
 * 能单独测、单独被引用的（Anthropic 侧也有一份同名的口子需要对齐）。
 */

export interface NormalizedUsage {
  input: number;
  output: number;
  cached: number;
  mode: 'native' | 'estimated' | 'unknown';
}

export function normalizeUsage(body: unknown): NormalizedUsage {
  const b = body as Record<string, unknown> | null;
  const u = b?.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== 'object') {
    return { input: 0, output: 0, cached: 0, mode: 'unknown' };
  }

  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

  /**
   * ── 两种命名都要认（D-54）──
   *
   * OpenAI：`prompt_tokens` / `completion_tokens`
   * Anthropic：`input_tokens` / `output_tokens`
   *
   * 原来只认前者。非流式路径没事（它解析的是 OpenAI 形状的 body），
   * 但流式累积器要吃 Anthropic 的 `message_start` / `message_delta`，
   * 于是输入恒为 0、只认得 output 一半 —— 表现为"输入 token 永远是 0"，
   * 而长上下文场景下输入恰恰是大头。
   *
   * 用 `??` 而不是相加：两家从不同时出现，同时出现只可能是某个兼容层
   * 的怪癖，此时 OpenAI 口径优先（它更常见）。
   */
  const prompt = num(u.prompt_tokens ?? u.input_tokens);
  const completion = num(u.completion_tokens ?? u.output_tokens);
  const details = u.prompt_tokens_details as Record<string, unknown> | undefined;
  const cached = Math.max(
    num(details?.cached_tokens),
    num(u.cached_tokens),
    num(u.cache_read_input_tokens),
  );

  /**
   * prompt_tokens 可能已含 cached（OpenAI 口径），也可能不含（部分兼容供应商）。
   * 判据不是猜，而是用 cached 与 prompt 的关系：若 cached > prompt，
   * 说明它被单独报了，必须折回；否则视为已含。
   */
  const inputTotal = cached > prompt ? prompt + cached : prompt;
  const cachedFinal = Math.min(cached, inputTotal);

  return { input: inputTotal, output: completion, cached: cachedFinal, mode: 'native' };
}

/**
 * 从一条 SSE data 行里抠 usage，**跨 chunk 累积**（D-54）。
 *
 * ── 为什么流式不能复用 `normalizeUsage` ──
 * 那个函数读的是完整响应体的 `body.usage`，只适用于非流式。流式场景下
 * usage 分散在事件流里，而且**各个上游的放法不一样**：
 *
 *   · OpenAI 标准：每个 chunk 都可能带 `usage`（需 `stream_options.include_usage`），
 *     通常只有最后一个非空，其余为 `{}` 或缺失
 *   · 兼容层（GLM / DeepSeek 等）：常在最后一个 `choices` 为空的块里给
 *   · Anthropic：`message_start` 给 `input_tokens`、`message_delta` 给
 *     `output_tokens` —— **分两次给，必须合并**，不能后者覆盖前者
 *
 * 所以这里做的是"见到就收、按字段取最大"的累积器，而不是一次性解析。
 * 取最大而不是取最后，是因为 Anthropic 那种分次上报会让"最后一个"
 * 只有 output；而计数只增不减，取大是安全的。
 *
 * ── 同一个 chunk 内复用 `normalizeUsage` 的口径 ──
 * 单块的解析仍然交给 `normalizeUsage`，避免"流式和非流式对 cached 的
 * 折回规则不一致"这种典型漂移。
 */
export interface UsageAccumulator {
  /** 喂一条 SSE data 的 JSON 文本（不是整帧，不含 `data: ` 前缀） */
  feed(jsonText: string): void;
  /** 取当前累计结果；从未见到 usage 时 `mode` 为 unknown */
  result(): NormalizedUsage;
}

export function createUsageAccumulator(): UsageAccumulator {
  let input = 0;
  let output = 0;
  let cached = 0;
  let seen = false;

  return {
    feed(jsonText: string): void {
      /**
       * 快速否定：没有 `usage` 字样的 chunk 占绝大多数（每个正文增量
       * 都是一条），先做字符串检查能省掉几乎全部 JSON.parse。
       * 这不是过早优化 —— 一条长回复可能有上千个 chunk。
       */
      if (!jsonText.includes('"usage"')) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonText);
      } catch {
        /** 非 JSON（`[DONE]` 之外的脏行）：静默跳过，不能因为一行坏了就丢整条统计 */
        return;
      }
      /**
       * ── usage 可能嵌在 `message` 里（Anthropic 的 `message_start`）──
       *
       * 顶层 `usage` 是 OpenAI 家族的放法；Anthropic 的 `message_start`
       * 事件把它放在 `message.usage`。只看顶层会漏掉**输入 token**，
       * 而输入往往是大头（长上下文场景下差两个数量级）。
       */
      const obj = parsed as { usage?: unknown; message?: { usage?: unknown } } | null;
      const u = obj?.usage ?? obj?.message?.usage;
      if (!u || typeof u !== 'object') return;

      /**
       * 统一成顶层之后再走 `normalizeUsage`：那个函数只认 `body.usage`，
       * 这里补一次位置归一，避免它为了"兼容流式"长出第二个分支。
       */
      const one = normalizeUsage(obj?.usage ? parsed : { usage: u });
      /**
       * `mode: 'unknown'` 表示这一块里没有任何可识别字段（例如 `usage: {}`），
       * 不能拿它把已有值刷成 0 —— OpenAI 的流式里这种空块很常见。
       */
      if (one.mode === 'unknown') return;

      seen = true;
      input = Math.max(input, one.input);
      output = Math.max(output, one.output);
      cached = Math.max(cached, one.cached);
    },

    result(): NormalizedUsage {
      return seen
        ? { input, output, cached, mode: 'native' }
        : { input: 0, output: 0, cached: 0, mode: 'unknown' };
    },
  };
}
