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

  const prompt = num(u.prompt_tokens);
  const completion = num(u.completion_tokens);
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
