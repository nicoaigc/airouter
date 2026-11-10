/**
 * 「换候选还有没有用」的两个布尔判定。
 *
 * ── 为什么要单独一个文件 ──
 * 判定本身只有一行，但它被 **四条路径** 用到：OpenAI 非流式、OpenAI 流式、
 * Anthropic 非流式、Anthropic 流式。四处各写一遍 `status === 429` 这类
 * 判断，迟早有一处漏掉 —— 而漏掉的代价是**用户多等几分钟**（见下）。
 *
 * 语义定义放在 core 的 `classifyStopSignal`（那里有完整的取舍说明），
 * 这里只做"拆成两个布尔"的适配：流式是手写循环，没法像 `tryCandidates`
 * 那样在返回值里携带信号，只能就地 `break` / 记状态。
 */
import { classifyStopSignal } from '@airouter/core';

/** 请求级错误：换 Key / 账号 / 模型都一样，应当立即放弃整条请求 */
export function isTerminalFailure(kind: string, statusCode?: number): boolean {
  return classifyStopSignal(kind, statusCode).terminal === true;
}

/** 账号级错误：同账号的其余 Key 共享配额，应当跳过它们但保留其它账号 */
export function isAccountWideFailure(kind: string, statusCode?: number): boolean {
  return classifyStopSignal(kind, statusCode).accountWide === true;
}
