/**
 * 插件体系（FR-23 / FR-24 / FR-25）。
 *
 * 三个文件的职责边界：
 *   registry.ts      清单校验与启用状态（纯内存，无 IO）
 *   loader.ts        从本机目录读清单 + 路径/域名白名单校验
 *   subscription.ts  把订阅凭据包装成上游（唯一的执行点）
 *
 * **没有"插件执行任意代码"的机制** —— 插件是声明式配置，
 * 由 subscription.ts 统一执行。理由见该文件头注释：
 * 网关进程里有全部上游密钥，为插件提供执行任意代码的能力
 * 代价过大，而收益（新增供应商）用声明式配置就能拿到。
 */
export * from './registry';
export * from './loader';
export * from './subscription';
export * from './materialize';
