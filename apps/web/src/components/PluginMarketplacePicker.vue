<script setup lang="ts">
/**
 * 在线插件市场 · 候选列表（D-36）。
 *
 * ── 只负责「选」，不负责「装」──
 * 点预检时把条目交给父抽屉，由父组件去下载源码、走 preview → review → commit。
 * 这样市场与手动上传共用**同一条**预检与落盘链路，不存在"从市场装"这条
 * 安全等级更低的旁路。
 *
 * ── 目录来源必须如实标注 ──
 * 目录源不可达时服务端会给内置快照（`source: 'snapshot'` / `stale: true`）。
 * 把它显示成"当前最新"是谎报：使用者会以为看到的是社区仓库此刻的清单。
 */
import { computed, onMounted, ref } from 'vue';
import { api, ApiError, type MarketplaceEntry, type MarketplaceList } from '../api/client';
import AppButton from '../components/AppButton.vue';

const emit = defineEmits<{ select: [entry: MarketplaceEntry] }>();
defineProps<{ busy?: boolean }>();

const list = ref<MarketplaceList | null>(null);
const loading = ref(false);
const refreshing = ref(false);
const error = ref<string | null>(null);
const query = ref('');
const selected = ref<string | null>(null);
const onlyNotInstalled = ref(false);

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

async function load(refresh = false): Promise<void> {
  if (refresh) refreshing.value = true;
  else loading.value = true;
  error.value = null;
  try {
    list.value = await api.pluginMarketplace(refresh);
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
    refreshing.value = false;
  }
}

onMounted(() => { void load(false); });

const filtered = computed<MarketplaceEntry[]>(() => {
  const q = query.value.trim().toLowerCase();
  return (list.value?.entries ?? []).filter((e) => {
    if (onlyNotInstalled.value && e.installed) return false;
    if (q === '') return true;
    return [e.name, e.package, e.summaryZh, e.summaryEn, ...e.providers]
      .join(' ').toLowerCase().includes(q);
  });
});

function choose(e: MarketplaceEntry): void {
  selected.value = e.package;
  emit('select', e);
}

const staleHint = computed<string | null>(() => {
  const l = list.value;
  if (!l || l.source === 'live') return null;
  if (l.source === 'snapshot') {
    return `目录源当前不可达，显示的是 ${l.snapshotDate ?? '内置'} 离线副本（${l.total} 个）。`
      + '插件代码仍会实时下载并逐项预检。';
  }
  return '目录源暂时不可达，显示的是上次成功拉取的缓存。';
});
</script>

<template>
  <div class="market">
    <div class="market__bar">
      <input
        v-model="query"
        class="input"
        type="search"
        placeholder="搜索名称、包名或 provider"
        aria-label="搜索插件市场"
        autocomplete="off"
      />
      <AppButton variant="ghost" :loading="refreshing" @click="load(true)">刷新目录</AppButton>
    </div>

    <label class="market__filter">
      <input v-model="onlyNotInstalled" type="checkbox" />
      <span>只看未安装</span>
    </label>

    <p v-if="staleHint" class="market__stale">! {{ staleHint }}</p>
    <div v-if="error" class="err" role="alert">{{ error }}</div>

    <div v-if="loading" class="market__empty">正在读取 magpie 社区插件目录…</div>
    <div v-else-if="!list?.available" class="market__empty">
      目录暂不可用。可切到「手动上传」安装本地 .mjs，或点「刷新目录」重试。
    </div>
    <div v-else-if="filtered.length === 0" class="market__empty">没有匹配的插件。</div>

    <ul v-else class="market__list">
      <li v-for="e in filtered" :key="e.package">
        <button
          type="button"
          class="item"
          :class="{ 'item--on': selected === e.package }"
          :disabled="busy"
          @click="choose(e)"
        >
          <span class="item__head">
            <span class="item__name">{{ e.name }}</span>
            <span v-if="e.installed" class="tag tag--on">已安装</span>
            <span v-if="e.community" class="tag">社区</span>
          </span>
          <span class="item__pkg mono">{{ e.package }}</span>
          <span class="item__sum">{{ e.summaryZh || e.summaryEn }}</span>
          <span class="item__providers">
            <span v-for="p in e.providers" :key="p" class="tag tag--p mono">{{ p }}</span>
            <span v-if="e.providers.length === 0" class="muted">未声明 provider</span>
          </span>
          <span class="item__go">预检并安装 →</span>
        </button>
      </li>
    </ul>

    <p class="card__hint">
      列表来自 magpie 社区仓库的固定目录（{{ list?.total ?? 0 }} 个 provider 插件）。
      点「预检并安装」后才会下载 <span class="mono">index.mjs</span>；
      服务端只做静态扫描、不执行代码，哈希、provider 与出站域名仍需你在下一步逐项核对。
    </p>
  </div>
</template>

<style scoped>
.market { display: flex; flex-direction: column; gap: var(--s-4); }
.market__bar { display: flex; gap: var(--s-3); align-items: center; }
.market__bar .input { flex: 1; }
.input {
  height: 34px; padding: 0 var(--s-4);
  background: var(--elevated); border: 1px solid var(--border-light); border-radius: var(--r-md);
  color: var(--fg); font-family: inherit; font-size: var(--t-sm);
}
.input:focus-visible { outline: 2px solid var(--neon); outline-offset: 1px; }
.market__filter {
  display: flex; align-items: center; gap: var(--s-3);
  font-size: var(--t-sm); color: var(--fg-3); cursor: pointer;
}
.market__filter input { accent-color: var(--neon); }
.market__stale {
  padding: var(--s-4); border: 1px solid var(--warn); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--warn); line-height: 1.7;
}
.market__empty {
  padding: var(--s-6); text-align: center; font-size: var(--t-sm); color: var(--fg-4);
  background: var(--elevated); border: 1px dashed var(--border-light); border-radius: var(--r-md);
}
.market__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--s-3); }
.item {
  width: 100%; display: flex; flex-direction: column; gap: var(--s-2);
  padding: var(--s-4); text-align: left; cursor: pointer;
  background: var(--elevated); border: 1px solid var(--border-light); border-radius: var(--r-md);
  color: var(--fg-2); font-family: inherit; font-size: var(--t-sm);
}
.item:hover:not(:disabled) { border-color: var(--neon); }
.item:disabled { opacity: 0.55; cursor: wait; }
.item--on { border-color: var(--neon); }
.item__head { display: flex; align-items: center; gap: var(--s-3); flex-wrap: wrap; }
.item__name { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.item__pkg { color: var(--fg-4); word-break: break-all; }
.item__sum { color: var(--fg-3); line-height: 1.6; }
.item__providers { display: flex; flex-wrap: wrap; gap: var(--s-2); margin-top: var(--s-1); }
.item__go { color: var(--neon); margin-top: var(--s-2); }
.tag {
  padding: 1px var(--s-3); border: 1px solid var(--border-light); border-radius: var(--r-sm);
  font-size: var(--t-xs); color: var(--fg-4);
}
.tag--on { color: var(--ok); border-color: var(--ok); }
.tag--p { background: var(--card); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.err {
  padding: var(--s-4); border: 1px solid var(--bad); border-radius: var(--r-md);
  color: var(--bad); font-size: var(--t-sm); line-height: 1.7;
}
</style>
