/**
 * 熔断状态类型与同步探测闸门。
 *
 * 单独成文件而不是放在 index.ts：`circuit.ts` 需要这个闸门，
 * 若从 index.ts 导入会形成 index ↔ circuit 的循环引用。
 * 循环引用在 ESM 下不一定立刻报错，但会让初始化顺序变得不可预测 ——
 * 那种 bug 表现为"某个导出偶尔是 undefined"，极难定位。
 */

export interface CircuitState {
  state: 'closed' | 'open' | 'half_open';
  probeInFlight: boolean;
  openedAtUtc: Date | null;
}

/**
 * 同步置位闸门：判断与置位之间不得夹 await（02 文档 §3.3）。
 *
 * 这个函数之所以是同步的、且只有这一个职责，是因为它守护的场景非常具体：
 * Half-Open 状态下同时到达 10 个请求，只允许 1 个作为探测放行。
 * 若判断与置位之间有任何异步间隙，10 个请求会全部读到 probeInFlight=false，
 * 全部置位成功，于是 10 个探测同时打到正在恢复的上游 —— 二次打压，
 * 而且从外部看只是"恢复时慢了一下"，不会有任何报错提示。
 */
export function tryAcquireProbe(state: CircuitState): boolean {
  if (state.state !== 'half_open' || state.probeInFlight) return false;
  state.probeInFlight = true;
  return true;
}

/** 状态转移的合法性表：任何其它转移都是 bug，应当被测试锁定 */
export const LEGAL_TRANSITIONS: ReadonlyArray<[CircuitState['state'], CircuitState['state']]> = [
  ['closed', 'open'],
  ['open', 'half_open'],
  ['half_open', 'closed'],
  ['half_open', 'open'],
];

export function isLegalTransition(
  from: CircuitState['state'],
  to: CircuitState['state']
): boolean {
  return from === to || LEGAL_TRANSITIONS.some(([f, t]) => f === from && t === to);
}
