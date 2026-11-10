/**
 * 「同账号被限流后跳过兄弟 Key」的统一实现（FR-10 等待时间优化）。
 *
 * ── 这个文件在修什么 ──
 * 实测：一个 2 MiB 请求撞上上游 `429 inference exceeds tpm/rpm limit`。
 * 商汤那个账号下有 **7 个 Key**，它们共享同一份 TPM/RPM 配额。
 * 网关逐个去试，每个还重试 3 次（每次最多 30s 超时），
 * **424 秒**后才返回 —— 而结论与第一次就返回完全一样。
 *
 * 用户感受是"卡了七分钟然后失败"，而真相是一次本可 5 秒结束的限流。
 *
 * ── 为什么单独抽出来 ──
 * 四条路径（OpenAI/Anthropic × 流式/非流式）都要这个判断。
 * 各写一遍 `blocked !== null && c.accountPk === blocked` 看似简单，
 * 但 Anthropic 流式那条第一次写就**漏了赋值**（只判不置），
 * lint 的 `prefer-const` 才把它暴露出来 —— 而那种漏法在运行时
 * 表现为"功能静默不生效"，正是本项目反复踩过的坑型。
 *
 * 抽成有类型约束的小工具后，"有判无置"变成编译期就能发现的问题。
 */
import type { AttemptFailure, ExpandedCandidate } from '@airouter/core';

/** 一条候选是否属于「已被限流账号」而被跳过 */
export type AccountWideBlocker = string | null;

/**
 * 若该候选属于被限流的账号，返回应当记入 failures 的条目；否则返回 null。
 *
 * 记 `skipped` 而不是 `failed` 是有意的：它**没有被真的投递过**。
 * 记 failed 有两个坏处：
 *  1. `fallbackCount` 虚高，看板上"fallback 很多"会被误读成"Key 质量差"；
 *  2. 运维会去清理这些 Key，而它们其实完全正常 —— 只是同账号的配额用完了。
 */
export function skipIfAccountBlocked(
  candidate: ExpandedCandidate,
  blocked: AccountWideBlocker,
): AttemptFailure | null {
  if (blocked === null || candidate.accountPk !== blocked) return null;
  return {
    keyPk: candidate.keyPk,
    accountName: candidate.accountName,
    realModel: candidate.realModel,
    kind: 'skipped',
    reason: `same account "${candidate.accountName}" is rate-limited; skipped without calling upstream`,
  };
}
