/**
 * 管理面统一出口。
 *
 * 装配在 packages/api（路由层），业务动作在本包内按能力域拆分
 * （suppliers / routing / keys），单文件 ≤800 行（NFR-12）。
 *
 * 依赖方向：admin → storage + contracts + core。
 * admin 不依赖 api：路由是"怎么暴露"，业务是"做什么"，
 * 反过来会让 api 的 HTTP 细节渗进业务层，测试也就必须造请求对象。
 */
export * from './errors';
export * from './suppliers';
export * from './routing';
export * from './keys';
export * from './portability';
