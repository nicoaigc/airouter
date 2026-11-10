/**
 * 「换候选还有没有用」的判定（流式路径适配）。
 *
 * ── 为什么要单独一个文件 ──
 * 判定本身只是一行，但它被 **四条路径** 用到：OpenAI 非流式、OpenAI 流式、
 * Anthropic 非流式、Anthropic 流式。四处各写一遍 `status === 400` 这类判断，
 * 迟早有一处漏掉。语义定义放在 core 的 `classifyStopSignal`（那里有完整
 * 取舍说明与实测数据），这里只做适配：流式是手写循环，没法像
 * `tryCandidates` 那样在返回值里携带信号，只能就地 `break`。
 */
import { classifyStopSignal } from '@airouter/core';

/** 请求级错误：换 Key / 账号 / 模型都一样，应当立即放弃整条请求 */
export function isTerminalFailure(kind: string, statusCode?: number): boolean {
  return classifyStopSignal(kind, statusCode).terminal === true;
}
