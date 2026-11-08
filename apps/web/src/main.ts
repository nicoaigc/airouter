import { createApp } from 'vue';
import App from './App.vue';
// 设计令牌：从 design-system/neon.css 复制而来，是唯一的事实源。
// 不直接在组件里写死颜色 —— 否则改主题要全项目搜 hex。
import './theme.css';

// ADR-010：Vue 3 SPA，无登录页 / 无 PWA / 无托盘耦合。
createApp(App).mount('#app');
