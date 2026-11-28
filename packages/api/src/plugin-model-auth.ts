/**
 * 插件 `models()` 钩子的凭据注入（D-69）。
 *
 * ── 为什么单独一个文件 ──
 * 目录刷新有三个入口（手动刷新 / 启用时建目录 / 启动引导），每个都要给
 * `modelsFromPlugin` 传同一个 `authFor`。把凭据读取抄三份，迟早有一份忘了
 * 按 `pluginSlot` 取、或忘了 `toRuntimeAuth` 的 oauth/api 判据 ——
 * 症状是"某个入口刷出来的模型和其他入口不一样"，最难查的那种。
 *
 * ── 为什么不在这里做续期 ──
 * 数据面投递的 `preparePluginDispatch` 会在 token 临近过期时 refresh 并落库。
 * 目录刷新**不主动**做这件事：刷新目录是管理动作，不该顺带轮换使用者的凭据；
 * 而且插件的 `models()` 各自处理不了 token 时会回退静态表（见各插件实现），
 * 一次失败的实时读取不会把目录清空。
 *
 * 但有些插件（如 meoo）的 `models()` 会自己取当前凭据并在过期时续期回写。
 * 那条回写走 `client.auth.set` → `plugin-auth-host`，槽位只从
 * `pluginSlotContext` 取。因此调用方必须用 `pluginSlotContext.run(slot, ...)`
 * 包住 `modelsFromPlugin`，并且 `authFor` 也读同一个 slot —— 读 A 写 default
 * 会让一次性 refresh token 作废，症状是"每天都要重新登录"。
 */
import type { Database } from '@airouter/storage';
import { DEFAULT_PLUGIN_SLOT, getPluginCredential } from '@airouter/storage';
import { toRuntimeAuth } from '@airouter/plugins';

/**
 * 给指定插件构造 `authFor(provider)`：按账户槽位读凭据并转成插件认识的 auth。
 *
 * `slot` 由调用方从账户的 `pluginSlot` 传入；省略时走 `default`（兼容存量单账号）。
 * 没登录返回 `null` —— `modelsFromPlugin` 据此跳过外呼，只用静态表。
 */
export function modelAuthFor(
  db: Database,
  pluginId: string,
  slot: string = DEFAULT_PLUGIN_SLOT,
): (provider: string) => Promise<unknown | null> {
  return async (provider) => {
    try {
      const cred = await getPluginCredential(db, pluginId, provider, slot);
      return cred ? toRuntimeAuth(cred) : null;
    } catch {
      /* 凭据读失败 = 未登录，不外呼；让调用方回退静态表 */
      return null;
    }
  };
}
