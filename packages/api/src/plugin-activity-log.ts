/**
 * 插件后台活动的操作留痕。
 *
 * ── 为什么要单独一层 ──
 * 自动续期（每分钟）与自动签到（每天）都是**后台动作**，没有请求上下文，
 * 出问题时使用者唯一能查的就是配置页底部的「操作留痕」。此前续期只在
 * 失败时打 console、成功完全静默，签到只落「当天」快照；于是「到底跑没跑、
 * 跑的哪一个」无从回答。这里把两者的结论统一写进只增不减的留痕表。
 *
 * ── 三条约定 ──
 *
 * ① **写留痕永不抛异常。** 续期/签到已经发生，不能因为审计表写入失败
 *    就让调用方误判成业务失败 —— 签到若被判失败，调度器重试整轮会把
 *    `claimed` 冲成 `already`，反而毁掉真实结果。
 *
 * ② **分类放 action，成败放 result。** 前端按 `result === 'ok'` 着色，
 *    所以 result 只写 ok/failed；`claimed` / `already` / `failed` 这类
 *    业务分类放 action 后缀。这样历史留痕里也能查到「今天新签了几个」，
 *    不必依赖只保留当天的快照表。
 *
 * ③ **target 只记标识，不记内容。** 插件名、账号名、槽位号都不是敏感
 *    信息；token、refresh token、上游错误正文一律不进留痕（错误信息走
 *    console 的结构化日志，且由调用方按需脱敏）。
 */
import { recordOperation, type Database } from '@airouter/storage';

export interface AutoRefreshTraceInput {
  pluginId: string;
  provider: string;
  slot: string;
  ok: boolean;
}

export interface CheckinTraceInput {
  pluginId: string;
  accountName: string;
  /** `claimed` / `already` / `ineligible` / `inactive` / `failed` */
  checkinClass: string;
  ok: boolean;
  /** 本次新得积分，有就带上；不进 result（前端只按 ok 着色） */
  credit?: number;
}

async function safeTrace(
  db: Database,
  action: string,
  target: string,
  ok: boolean,
): Promise<void> {
  try {
    await recordOperation(db, { action, target, result: ok ? 'ok' : 'failed' });
  } catch (err) {
    // 丢一条留痕不可怕，不知道自己在丢才可怕
    console.warn('[plugins] failed to record background activity trace', {
      action,
      target,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

/** 一轮后台续期真正 attempted 了某个凭据后调用；跳过的不写，避免每分钟刷屏 */
export async function recordAutoRefreshTrace(
  db: Database,
  input: AutoRefreshTraceInput,
): Promise<void> {
  await safeTrace(
    db,
    `plugin.credential.auto-refresh:${input.ok ? 'ok' : 'failed'}`,
    `plugin:${input.pluginId} / provider:${input.provider} / slot:${input.slot}`,
    input.ok,
  );
}

/**
 * 一次签到（自动批量或手动单账号）的结论。
 *
 * `checkinClass` 直接进 action：`plugin.checkin.auto:claimed` 这类名字
 * 在留痕表格里一眼可读，也便于按前缀区分是谁触发的。
 */
export async function recordCheckinTrace(
  db: Database,
  input: CheckinTraceInput,
  source: 'auto' | 'manual',
): Promise<void> {
  const credit = input.credit === undefined ? '' : ` / +${input.credit} credit`;
  await safeTrace(
    db,
    `plugin.checkin.${source}:${input.checkinClass}`,
    `plugin:${input.pluginId} / account:${input.accountName}${credit}`,
    input.ok,
  );
}
