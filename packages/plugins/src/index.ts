/**
 * 插件体系（FR-23 / FR-24 / FR-25 / D-30）。
 *
 * 文件的职责边界：
 *   registry.ts         清单校验与启用状态（纯内存，无 IO）
 *   loader.ts           从本机目录读清单 + 路径/域名白名单校验
 *   subscription.ts     把**声明式**订阅凭据包装成上游（不执行代码）
 *   runtime.ts          **可执行**插件加载（D-30 新增，四道闸门）
 *   runtime-adapter.ts  把插件交出的 fetch 接到数据面投递
 *
 * ── 两种执行模型并存，但刻意分开 ──
 * `subscription.ts` 是声明式的（读文件取 token），`runtime.ts` 是可执行的
 * （跑插件代码）。**清单里两者互斥**（见 contracts 的 superRefine），
 * 因为"一个插件到底会做什么"必须是能一眼回答的。
 *
 * 为什么现在有了运行时：magpie/OpenCode 生态的 40 个订阅插件全是可执行 JS，
 * 它们的价值在运行时逻辑（OAuth 流程、token 轮换、请求改写），JSON 表达不了。
 * 代价与闸门见 runtime.ts 头注释 —— 那里如实写明了"闸门挡不住什么"。
 */
export * from './registry';
export * from './loader';
export * from './plugin-source-scan';
export * from './subscription';
export * from './materialize';
export * from './runtime';
export * from './runtime-adapter';
export * from './runtime-dispatch';
export * from './runtime-registry';
export * from './plugin-account-actions';
export * from './login-session';
