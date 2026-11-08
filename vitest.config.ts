import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const names = [
  'contracts', 'core', 'protocols', 'storage', 'upstream',
  'api', 'admin', 'plugins', 'catalog', 'app',
];
const alias: Record<string, string> = {};
for (const n of names) {
  alias[`@airouter/${n}`] = fileURLToPath(new URL(`./packages/${n}/src/index.ts`, import.meta.url));
}

export default defineConfig({
  resolve: { alias },
  test: {
    environment: 'node',
    include: ['packages/**/test/**/*.test.ts'],
    clearMocks: true,
    /**
     * PGlite 是 WASM 版 PostgreSQL，每个测试文件各起一个实例。
     * 默认高并发会同时拉起十几个 WASM runtime，CPU 饥饿让**无关文件**
     * 超时（/ready 30 s 超时、流式 5 s 超时、seed 撞唯一键），
     * 表现为「单跑全绿、全量偶发红」。限制并发换门禁可复现，
     * 代价只是全量测试多十几秒。
     */
    maxWorkers: 2,
  },
});
