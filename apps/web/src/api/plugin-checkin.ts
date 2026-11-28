/**
 * 签到候选的只读预览。
 *
 * ── 为什么单独成文件 ──
 * `client.ts` 贴着 800 行门禁（check:lines）；这里只依赖它导出的 `request`，
 * 单向引用不成环，与 catalog-admin.ts / account-types.ts 是同一套拆法。
 *
 * ── 两个只读端点，回答两个不同的问题 ──
 * /preview 回答"谁可以签"（能力）：只列候选名单，不执行签到、不打上游。
 * /status 回答"谁签过了"（当天事实）：读签到时落库的快照，同样不打上游。
 * 逐个账号查额度虽然也能看出今天签没签，但那会触发上游调用，
 * 账号多时总览会明显变慢，且上游失败会污染整页。
 */
import { request } from './client';

export interface CheckinCandidate {
  pluginId: string;
  accountPk: string;
  accountName: string;
  provider: string;
}

export type CheckinSkipReason =
  | 'no_checkin_hook'
  | 'code_not_loaded'
  | 'no_accounts'
  | 'no_credentials';

export interface CheckinSkip {
  pluginId: string;
  reason: CheckinSkipReason;
}

export interface CheckinPreview {
  willCheckin: CheckinCandidate[];
  skipped: CheckinSkip[];
  message: string;
}

export function pluginCheckinPreview(): Promise<CheckinPreview> {
  return request<CheckinPreview>('/plugins/checkin-all/preview');
}

/** 当天已落库的签到结论（自动签到 / 手动签到都会写） */
export interface CheckinStatusRow {
  pluginId: string;
  accountPk: string;
  ok: boolean;
  outcome: string | null;
  checkinClass: 'claimed' | 'already' | 'ineligible' | 'inactive' | 'failed';
  credit: number | null;
  message: string | null;
  checkedAt: string;
}

export interface CheckinStatus {
  day: string;
  results: CheckinStatusRow[];
  message: string;
}

export function pluginCheckinStatus(): Promise<CheckinStatus> {
  return request<CheckinStatus>('/plugins/checkin-status');
}
