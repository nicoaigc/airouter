import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  plugins: [vue()],
  /**
   * SPA 回退（history 路由的前提）。
   *
   * `'spa'` 是 vite 的默认值，但这里**显式写出来**：默认值会随版本变化，
   * 而它决定了一件要命的事 —— 用户刷新 `/logs` 时，dev 服务器必须
   * 返回 index.html 而不是 404。它一旦被改成 `'mpa'`，
   * 表现是"点进某个页面后刷新就白屏"，而改动本身看起来毫无关联。
   *
   * ⚠️ 生产部署同样需要这条：`dist` 是纯静态产物，任何静态服务器
   * （nginx / caddy / 本项目的 `pnpm preview`）都必须配
   * "未命中的路径 → index.html"，否则直达与刷新都会 404。
   * `pnpm preview` 由 vite 自己提供，行为与 dev 一致。
   */
  appType: 'spa',
  server: {
    // 仅本机（NFR-16 精神）；39001 避开后端 39000。
    // 绑定字面量由 scripts/check-boundary.mjs 静态断言守护，别改成变量。
    host: '127.0.0.1',
    port: 39001,
    proxy: {
      /**
       * 代理到后端。
       *
       * 为什么不直接让前端用绝对地址 http://127.0.0.1:39000：
       * 那会带来跨源问题 —— 后端会看到 Origin: http://127.0.0.1:39001，
       * 而本机边界只校验 host（允许任意端口），所以其实能通过。
       * 但用代理更稳：浏览器视角下所有请求都是同源，不产生预检，
       * 也不会因为将来加上更严的 Origin 校验而突然全体 403。
       *
       * 注意 changeOrigin 必须为 false：它会改写 Host 头，
       * 而后端恰恰是靠 Host 判断"是不是本机"的。
       * 若改成 true，Host 会变成 127.0.0.1:39001 —— 虽然仍是本机，
       * 但这条链路就依赖"代理帮我改对了"，而不是"浏览器发的是对的"。
       */
      '/api': {
        target: 'http://127.0.0.1:39000',
        changeOrigin: false,
      },
      '/v1': {
        target: 'http://127.0.0.1:39000',
        changeOrigin: false,
      },
    },
  },
  build: { outDir: 'dist' },
});
