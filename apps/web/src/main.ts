import { createApp } from 'vue';
import App from './App.vue';
// 设计令牌：从 design-system/neon.css 复制而来，是唯一的事实源。
// 不直接在组件里写死颜色 —— 否则改主题要全项目搜 hex。
import './theme.css';
import { applyInitialTheme } from './theme';

/**
 * 主题必须在 `createApp` **之前**应用。
 *
 * 顺序反了会看到一帧错误底色：Vue 挂载要等组件树创建完，
 * 而那之前 DOM 已经可能被浏览器绘制。`applyInitialTheme` 是同步的，
 * 它写 `data-theme` 的那一刻样式就生效了，挂载只是往里填内容。
 */
applyInitialTheme();

// ADR-010：Vue 3 SPA，无登录页 / 无 PWA / 无托盘耦合。
createApp(App).mount('#app');
