<script setup lang="ts">
/**
 * 应用外壳：侧栏 + 内容区。
 *
 * 导航是**手写的路由表 + hash 切换**，没有引 vue-router。
 * 理由：10 个平级页面、无嵌套路由、无路由守卫、无动态参数。
 * 为这点需求引入一个完整路由库，换来的是"多一个依赖要跟着升级"。
 * 如果将来出现嵌套或守卫需求，再换不迟 —— 那时才真的需要。
 */
import { computed, ref, onMounted, onUnmounted } from 'vue';
import UiHost from './components/UiHost.vue';
import SuppliersView from './views/SuppliersView.vue';
import RoutingView from './views/RoutingView.vue';
import ClientKeysView from './views/ClientKeysView.vue';
import LogsView from './views/LogsView.vue';
import OverviewView from './views/OverviewView.vue';
import GuideView from './views/GuideView.vue';
import AlertsView from './views/AlertsView.vue';
import ConfigView from './views/ConfigView.vue';
import CatalogView from './views/CatalogView.vue';
import PluginsView from './views/PluginsView.vue';

type PageKey =
  | 'overview' | 'suppliers' | 'routing' | 'client-keys' | 'logs'
  | 'guide' | 'alerts' | 'config' | 'catalog' | 'plugins';

interface NavItem {
  key: PageKey;
  label: string;
  /** 分组：Overview 用青色，System 用品红（沿用原型的双色分组语言） */
  group: 'overview' | 'system';
}

const NAV: NavItem[] = [
  { key: 'overview', label: '总览', group: 'overview' },
  { key: 'routing', label: '智能路由', group: 'overview' },
  { key: 'suppliers', label: '供应商', group: 'overview' },
  { key: 'catalog', label: '模型目录', group: 'overview' },
  { key: 'plugins', label: '插件管理', group: 'overview' },
  { key: 'alerts', label: '告警', group: 'system' },
  { key: 'logs', label: '请求日志', group: 'system' },
  { key: 'client-keys', label: 'API Keys', group: 'system' },
  { key: 'config', label: '系统配置', group: 'system' },
  { key: 'guide', label: '使用指南', group: 'system' },
];

const current = ref<PageKey>('overview');

function readHash(): void {
  const h = window.location.hash.replace(/^#\/?/, '');
  if (NAV.some((n) => n.key === h)) current.value = h as PageKey;
}

function goto(key: PageKey): void {
  current.value = key;
  window.location.hash = `#/${key}`;
}

onMounted(() => {
  readHash();
  window.addEventListener('hashchange', readHash);
});
onUnmounted(() => window.removeEventListener('hashchange', readHash));

const view = computed(() => {
  switch (current.value) {
    case 'suppliers': return SuppliersView;
    case 'routing': return RoutingView;
    case 'client-keys': return ClientKeysView;
    case 'logs': return LogsView;
    case 'guide': return GuideView;
    case 'alerts': return AlertsView;
    case 'config': return ConfigView;
    case 'catalog': return CatalogView;
    case 'plugins': return PluginsView;
    default: return OverviewView;
  }
});

const navGroups = [
  { key: 'overview' as const, label: 'OVERVIEW', items: NAV.filter((n) => n.group === 'overview') },
  { key: 'system' as const, label: 'SYSTEM', items: NAV.filter((n) => n.group === 'system') },
];
</script>

<template>
  <div class="shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand__mark" aria-hidden="true"></span>
        <span class="brand__name">AIRouter</span>
      </div>

      <nav aria-label="主导航">
        <div v-for="g in navGroups" :key="g.key" class="nav-group">
          <p class="nav-group__label">{{ g.label }}</p>
          <button
            v-for="item in g.items"
            :key="item.key"
            :class="['nav-item', { 'is-active': current === item.key }, `nav-item--${g.key}`]"
            :aria-current="current === item.key ? 'page' : undefined"
            @click="goto(item.key)"
          >
            {{ item.label }}
          </button>
        </div>
      </nav>

      <p class="sidebar__foot">仅 127.0.0.1 · 无账号</p>
    </aside>

    <main class="main">
      <component :is="view" />
    </main>

    <UiHost />
  </div>
</template>

<style scoped>
.shell {
  display: grid;
  grid-template-columns: 200px 1fr;
  min-height: 100vh;
}

.sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--s-8);
  padding: var(--s-6) var(--s-4);
  border-right: 1px solid var(--border);
  background: var(--shell);
  position: sticky;
  top: 0;
  height: 100vh;
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  padding: 0 var(--s-4);
}

.brand__mark {
  width: 10px;
  height: 10px;
  border-radius: 2px;
  background: var(--neon);
  box-shadow: 0 0 10px var(--neon-dim);
}

.brand__name {
  font-size: var(--t-md);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--fg);
}

nav { display: flex; flex-direction: column; gap: var(--s-8); }

.nav-group { display: flex; flex-direction: column; gap: 2px; }

.nav-group__label {
  font-size: var(--t-2xs);
  letter-spacing: 0.1em;
  color: var(--fg-4);
  padding: 0 var(--s-4) var(--s-3);
}

.nav-item {
  display: block;
  width: 100%;
  text-align: left;
  padding: var(--s-3) var(--s-4);
  border: none;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
  transition: color var(--dur) var(--ease), background var(--dur) var(--ease);
}

.nav-item:hover { color: var(--fg); background: var(--elevated); }

.nav-item:focus-visible {
  outline: 2px solid var(--neon);
  outline-offset: -2px;
}

/* 分组用不同强调色：Overview 青 / System 品红 —— 沿用原型的双色语言 */
.nav-item--overview.is-active {
  background: color-mix(in srgb, var(--neon) 12%, transparent);
  color: var(--neon);
}
.nav-item--system.is-active {
  background: color-mix(in srgb, var(--fuchsia) 12%, transparent);
  color: var(--fuchsia);
}

.sidebar__foot {
  margin-top: auto;
  padding: 0 var(--s-4);
  font-size: var(--t-2xs);
  color: var(--fg-4);
}

.main {
  min-width: 0;
  padding: var(--s-8);
}
</style>
