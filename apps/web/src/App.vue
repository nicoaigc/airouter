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
      <!--
        滚动容器必须**在这一层**，不能指望各 View 自带。
        理由：10 个 View 的模板根元素都是裸 `<section>`，没有任何滚动样式。
        历史上 theme.css 里写过 `.view { overflow-y: auto }`，
        但从来没有元素带 `view` 这个 class，所以那条规则是**死代码** ——
        这正是"页面超长无法滚动"的第二层原因。
        在这里包一层，一次覆盖全部 View，也不会因为新增页面而漏掉。
      -->
      <div class="view">
        <component :is="view" />
      </div>
    </main>

    <UiHost />
  </div>
</template>

<style scoped>
/**
 * 布局高度必须**固定为视口高度**，不能用 min-height。
 *
 * ── 曾经的 bug：页面超长时无法滚动 ──
 * 旧写法是 `min-height: 100vh`。它的语义是"至少一屏高，内容多了可以更高"，
 * 于是内容超长时 `.shell` 会真的长到超过视口。
 * 但 `body` 上有 `overflow: hidden`（为禁掉整页滚动），
 * 结果就是**超出的部分永远看不到，也没有任何滚动条**。
 *
 * 更隐蔽的是：`.view { overflow-y: auto }` 看起来是对的，实际完全失效 ——
 * 因为 `.shell` 没有固定高度，`.main` 就被内容撑开，
 * `.view` 的可滚动区域等于它自己的内容高度，天然滚不动。
 *
 * 正确做法：`.shell` 锁死 `height: 100vh`，高度约束一路传下去
 * （`.main` 是 flex 容器、`.view` 是 flex:1 的滚动容器），
 * 滚动只发生在 `.view` 内部，侧栏与页头保持不动。
 *
 * `100dvh` 优先：移动端浏览器地址栏收起/展开时 `100vh` 会算错，
 * 导致底部被裁掉一截。`dvh` 是动态视口高度，能自动跟随。
 * 前面用 `100vh` 兜底，旧浏览器不认 dvh 时仍能正常显示。
 */
.shell {
  display: grid;
  grid-template-columns: 200px 1fr;
  height: 100vh;
  height: 100dvh;
  /* 关键：grid 子项默认 min-height:auto 会被内容撑开，
     必须显式归零，否则内部 flex 链条的滚动容器依然失效 */
  min-height: 0;
  overflow: hidden;
}

.sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--s-8);
  padding: var(--s-6) var(--s-4);
  border-right: 1px solid var(--border);
  background: var(--shell);
  /**
   * 不再需要 sticky：父级 `.shell` 已经锁死视口高度且不滚动，
   * 侧栏自然就在原位。保留 sticky 反而有害 ——
   * 它在一个 `overflow: hidden` 的容器里等于无操作，容易让人误判布局逻辑。
   */
  height: 100%;
  min-height: 0;
  overflow: hidden;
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
