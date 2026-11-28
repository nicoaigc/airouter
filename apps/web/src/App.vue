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
import {
  currentMode, cycleTheme, onThemeChange, type ThemeMode, type ResolvedTheme,
} from './theme';
import SuppliersView from './views/SuppliersView.vue';
import RoutingView from './views/RoutingView.vue';
import ClientKeysView from './views/ClientKeysView.vue';
import LogsView from './views/LogsView.vue';
import OverviewView from './views/OverviewView.vue';
import GuideView from './views/GuideView.vue';
import AlertsView from './views/AlertsView.vue';
import CircuitsView from './views/CircuitsView.vue';
import ConfigView from './views/ConfigView.vue';
import CatalogView from './views/CatalogView.vue';
import PluginsView from './views/PluginsView.vue';

type PageKey =
  | 'overview' | 'suppliers' | 'routing' | 'client-keys' | 'logs'
  | 'guide' | 'alerts' | 'circuits' | 'config' | 'catalog' | 'plugins';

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
  { key: 'circuits', label: '熔断管理', group: 'system' },
  { key: 'logs', label: '请求日志', group: 'system' },
  { key: 'client-keys', label: 'API Keys', group: 'system' },
  { key: 'config', label: '系统配置', group: 'system' },
  { key: 'guide', label: '使用指南', group: 'system' },
];

const current = ref<PageKey>('overview');

/**
 * 路由用 **History API**，不用 hash。
 *
 * ── 为什么不引 vue-router ──
 * 10 个平级页面、无嵌套路由、无路由守卫、无动态参数（原先就如此）。
 * 这一点需求用 30 行手写就够；引入路由库换来的是"多一个依赖要跟着升级"。
 * 如果将来出现嵌套或守卫需求，再换不迟 —— 那时才真的需要。
 *
 * ── history 模式的前提：服务器必须回退到 index.html ──
 * 这是它与 hash 最本质的差别，也是**唯一需要服务端配合**的地方：
 *   hash 模式：`/#/logs` 里 `#` 之后的内容**永远不会发给服务器**，
 *             所以刷新、直达、分享链接都不会 404 —— 服务器只看到 `/`。
 *   history 模式：`/logs` 是一个真实路径，服务器必须认识它。
 *             不认识就是 404 —— 用户的观感是"刷新一下就白屏"。
 * 因此 vite 侧配了 SPA fallback（见 vite.config.ts 的 spaFallback）。
 *
 * ── 旧链接的兼容 ──
 * 换模式后，之前的 `/#/logs`、面板里存下的 hash 链接都会落在 `/`
 * 上然后把 hash 丢掉 —— 表现是"点了链接回到总览"。所以启动时
 * 先看 hash 里有没有旧格式路径，有就用它替换当前地址。
 * 这段只在挂载时做一次，不做持续监听：新链接不再产生 hash。
 */
const ROUTE_PREFIX = '';

/** 当前 URL → 页面 key。不认识的一律回落总览（不 404、不白屏） */
function readPath(): PageKey {
  const raw = window.location.pathname.replace(/^\/+|\/+$/g, '');
  const key = raw.split('/')[0] ?? '';
  return NAV.some((n) => n.key === key) ? (key as PageKey) : 'overview';
}

/**
 * 把旧 hash 链接迁到新路径。返回是否发生了迁移（用于决定要不要再 replaceState）。
 *
 * 两种旧形态都要认：`/#/logs` 与 `#/logs`（后者在 `/` 下等价）。
 * 迁移后**清掉 hash**，否则地址栏会同时出现 `/logs#/logs`，
 * 那种"两套路由并存"的状态最难排查。
 */
function migrateLegacyHash(): boolean {
  const h = window.location.hash.replace(/^#\/?/, '');
  if (!h) return false;
  const key = h.split('?')[0] ?? '';
  if (!NAV.some((n) => n.key === key)) return false;
  window.history.replaceState(null, '', `${ROUTE_PREFIX}/${key}`);
  return true;
}

function goto(key: PageKey): void {
  if (key === current.value) return;
  current.value = key;
  /**
   * `pushState` 而不是 `replaceState`：使用者点侧栏是**导航**，
   * 应该能用浏览器后退回到上一页。若用 replace，后退会直接跳出应用。
   *
   * 不在这里发 `popstate` 事件 —— 那会让 history 自己触发的监听
   * 与这次主动跳转重复执行一遍（前者已由浏览器负责）。
   */
  window.history.pushState(null, '', `${ROUTE_PREFIX}/${key}`);
  /**
   * 刻意**不**滚动复位：本应用每个 View 自己管滚动（`.view` 容器），
   * 内容高度差异很大。统一滚到顶会让"在长日志页翻到中间"的使用者
   * 一切页就丢失位置。若将来需要，应按 key 记忆滚动位置而不是复位。
   */
}

/** 浏览器前进/后退 */
function onPopState(): void {
  current.value = readPath();
}

/**
 * 拦截站内 `<a href="/xxx">` 的点击，改走 pushState。
 *
 * ── 为什么需要这一步 ──
 * 换成 history 模式后，正文里的链接必须写成真实路径（`/logs`）才能
 * 被收藏、被中键新开标签。但直接点它会触发**整页加载**：
 * 整个 SPA 重新走下 js bundle，滚动位置、当前筛选条件、
 * 抽屉的开合状态全部丢失 —— 使用者的感受是"点了个链接，页面闪了一下"。
 *
 * ── 为什么用事件委托而不是让每个链接自己处理 ──
 * 十个 View 里会不断有新的站内链接出现（指南页现在就有 7 个）。
 * 逐个绑 `@click.prevent` 必然会漏；而委托挂在 document 上一次就够，
 * 且**不必改各 View 的模板** —— 它们只写 `data-route` 这个声明性标记。
 *
 * 用 `data-route` 显式标注而不是"路径像站内"就拦：外链
 * （https://…）与将来可能的下载链接不该被劫持。显式标记让意图可见。
 */
function onDocumentClick(e: MouseEvent): void {
  /**
   * 只处理"干净"的左键单击。带修饰键的点击是使用者的明确意图：
   * Ctrl/Cmd+点击新标签、Shift+点击新窗口、中键新标签 —— 都不能拦，
   * 否则会把"新开一个标签对比两个页面"这个动作变成原地跳转。
   */
  if (e.defaultPrevented || e.button !== 0) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

  const el = (e.target as HTMLElement | null)?.closest?.('a[data-route]');
  if (!el) return;
  const href = el.getAttribute('href');
  if (!href) return;

  const key = href.replace(/^\/+/, '').split('/')[0] ?? '';
  if (!NAV.some((n) => n.key === key)) return;

  e.preventDefault();
  goto(key as PageKey);
}

onMounted(() => {
  /**
   * 顺序有意义：先迁移旧 hash（会改地址栏），再按新路径定页面。
   * 反过来的话，迁移完成的瞬间页面还停在迁移前的 key 上 ——
   * 而 `migrateLegacyHash` 用了 `replaceState`，不会触发 `popstate`，
   * 于是那个错误状态会一直留着。
   */
  migrateLegacyHash();
  current.value = readPath();
  window.addEventListener('popstate', onPopState);
  document.addEventListener('click', onDocumentClick);
});
onUnmounted(() => window.removeEventListener('popstate', onPopState));
onUnmounted(() => document.removeEventListener('click', onDocumentClick));
onUnmounted(() => offTheme?.());

const view = computed(() => {
  switch (current.value) {
    case 'suppliers': return SuppliersView;
    case 'routing': return RoutingView;
    case 'client-keys': return ClientKeysView;
    case 'logs': return LogsView;
    case 'guide': return GuideView;
    case 'alerts': return AlertsView;
    case 'circuits': return CircuitsView;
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

/* ── 主题 ─────────────────────────────────────────────────── */

/**
 * 三态循环而不是两态开关：使用者心里是「跟着系统 / 强制亮 / 强制暗」三选一。
 * 只做亮暗两态会丢掉「跟随系统」—— 系统日落切暗色时界面不动，
 * 每天要手点一次。按钮标签直接写当前模式，不写"切换主题"这种空话。
 */
const mode = ref<ThemeMode>(currentMode());
const resolved = ref<ResolvedTheme>(mode.value === 'dark' ? 'dark' : 'light');

const MODE_LABEL: Record<ThemeMode, string> = {
  system: '跟随系统',
  light: '亮色',
  dark: '暗色',
};
const themeLabel = computed(() => MODE_LABEL[mode.value]);
const themeTitle = computed(() => `主题：${MODE_LABEL[mode.value]}（点击切换）`);

/**
 * 图标跟着**实际主题**走，不跟模式走：
 * 跟随系统且系统是暗色时，"跟随系统"这个模式下应该显示月亮 ——
 * 使用者关心的是"现在看到的是什么"，不是内部状态名。
 */
const themeIcon = computed(() => {
  if (mode.value === 'system') {
    return `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
      <rect x="2" y="3.5" width="12" height="8.5" rx="1.5"/><path d="M5.5 14h5"/>
    </svg>`;
  }
  return resolved.value === 'dark'
    ? `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
        <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3a5.5 5.5 0 1 0 6.5 6.5Z"/>
      </svg>`
    : `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5">
        <circle cx="8" cy="8" r="3"/><path d="M8 1v1.6M8 13.4V15M1 8h1.6M13.4 8H15M3.1 3.1l1.1 1.1M11.8 11.8l1.1 1.1M12.9 3.1l-1.1 1.1M4.2 11.8l-1.1 1.1"/>
      </svg>`;
});

let offTheme: (() => void) | null = null;
function toggleTheme(): void {
  cycleTheme();
}

onMounted(() => {
  /* 订阅而不是在这里读一次：跟随系统时，系统变色要同步更新标签与图标 */
  offTheme = onThemeChange((m, r) => {
    mode.value = m;
    resolved.value = r;
  });
});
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

      <div class="sidebar__foot">
        <button
          class="theme-toggle"
          :title="themeTitle"
          :aria-label="themeTitle"
          @click="toggleTheme"
        >
          <span class="theme-toggle__icon" aria-hidden="true" v-html="themeIcon"></span>
          <span class="theme-toggle__label">{{ themeLabel }}</span>
        </button>
        <p class="sidebar__note">仅 127.0.0.1 · 无账号</p>
      </div>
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
/**
 * 底色改用 wash 令牌，不用 `color-mix(in srgb, ...)`。
 *
 * 原因：真机实测 `color-mix` 的 12% 品红被算成接近**纯品红**，
 * 侧栏那一条亮得像选中了整个区域，完全压过正文（亮暗两种主题都如此）。
 * 换成显式 rgba 令牌后，同一个透明度在任何浏览器上都一致，
 * 并且能针对亮/暗分别定值 —— `color-mix` 只能给出一个公式。
 */
.nav-item--overview.is-active {
  background: var(--wash-2);
  color: var(--neon);
}
.nav-item--system.is-active {
  background: var(--fxwash-2);
  color: var(--fuchsia);
}

/**
 * ── 亮色下**不分双色**，统一用青 ──
 *
 * 双色分组是暗色主题的语言：深底上品红与青的"视觉重量"接近，
 * 两条并列能读出"这是两组"。但白底上品红（哪怕 9% 也一样）
 * 天然比青抢眼得多，于是 SYSTEM 组的那一行看起来像"警告"或"出错"，
 * 而它只是普通导航 —— 颜色传达了错误语义。
 *
 * 所以亮色下把分组色让位给「层级」：所有选中项同色，靠位置（OVERVIEW /
 * SYSTEM 的标题）来区分分组。这不是妥协，是白底本来就不需要颜色辅助分组。
 * 品红只保留在真正需要警示的地方（危险按钮、错误标签）。
 *
 * ⚠️ 整条选择器都包在 `:global()` 里，不能只包前半段。
 * scoped 样式会给**每**个简单选择器追加 `[data-v-xxx]`，
 * 写成 `:global([data-theme=light]) .nav-item--system.is-active` 时
 * 后半段会变成 `.nav-item--system.is-active[data-v-xxx]` ——
 * 属性确实会命中，但特异性(0,3,0)低于上面那条 `.nav-item--system.is-active`
 * 加上 scoped 属性后的 (0,3,0)+…… 实际被覆盖，改了看不出效果。
 */
:global([data-theme="light"] .nav-item--system.is-active) {
  background: var(--wash-2);
  color: var(--neon);
}

.sidebar__foot {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  gap: var(--s-3);
  padding: 0 var(--s-4);
  font-size: var(--t-2xs);
  color: var(--fg-4);
}

.sidebar__note {
  font-size: var(--t-2xs);
  color: var(--fg-4);
}

/**
 * 主题切换按钮。
 *
 * 做成整行的「按钮」而不是角落的小图标：侧栏底部这块本来就有空间，
 * 一行文字直接写出当前模式（"跟随系统"），比一个需要 hover 才知道含义的
 * 图标更好懂 —— 而"这个按钮是干什么的"正是主题开关最常见的困惑。
 */
.theme-toggle {
  display: flex;
  align-items: center;
  gap: var(--s-3);
  width: 100%;
  padding: var(--s-3) var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--elevated);
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--t-2xs);
  line-height: 1;
  cursor: pointer;
  transition: color var(--dur) var(--ease), border-color var(--dur) var(--ease),
    background var(--dur) var(--ease);
}

.theme-toggle:hover {
  color: var(--fg);
  border-color: var(--border-light);
  background: var(--raised);
}

/* 焦点必须可见：这是可 Tab 到的交互元素，键盘使用者要能看见自己在哪 */
.theme-toggle:focus-visible {
  outline: 2px solid var(--neon);
  outline-offset: 1px;
}

.theme-toggle__icon {
  display: inline-flex;
  align-items: center;
  color: var(--neon);
}

.theme-toggle__label {
  letter-spacing: 0.02em;
}

.main {
  min-width: 0;
  padding: var(--s-8);
}
</style>
