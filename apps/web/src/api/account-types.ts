/**
 * 供应商账户的视图类型（从 client.ts 外置，避免贴着 800 行门禁）。
 *
 * 熔断策略字段也在这里一并对齐后端 AccountRow：
 * `null` = 用全局默认，非 null = 这个账户自己的五个旋钮。
 */
import type { AccountCircuitPolicy } from './circuit-types';

export interface AccountRow {
  accountPk: string;
  name: string;
  providerType: string;
  openaiBaseUrl: string | null;
  anthropicBaseUrl: string | null;
  anthropicAuthStyle: string | null;
  anthropicStreamProtocol: string | null;
  /** 运行时插件 provider id（D-31）；非插件账户为 null */
  pluginProvider: string | null;
  /** 该账户用的插件凭据槽位（D-37）；null 等价 default */
  pluginSlot: string | null;
  /** 账户级熔断策略；null = 用全局默认 */
  circuitPolicy: AccountCircuitPolicy | null;
  status: string;
  keyCount: number;
}
