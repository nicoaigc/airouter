// 入口 server.ts 会立即 listen()，故 index.ts 只导出可测试的纯逻辑。
export * from './config';
export * from './lag';
export * from './retention-janitor';
