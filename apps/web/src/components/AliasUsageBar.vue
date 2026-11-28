<script setup lang="ts">
/**
 * 智能路由右侧的「当天 token 消耗」。
 *
 * ── 为什么不在左侧别名导航里 ──
 * 别名列只有 260px，一行要放别名 + 消耗 + 候选数 + 删除按钮，
 * 长别名必然被挤成省略号 —— 路由反而看不全。消耗是**所选别名的上下文**，
 * 放到右侧候选区才对；左侧一列只负责选人，信息密度压到最低。
 *
 * ── 口径固定本地当天 [00:00, 次日 00:00) ──
 * 后端 /stats 默认是滚动 24 小时，不显式传 from/to 就会把昨天的量算进来。
 * `to` 用次日零点而不是「现在」：窗口与日历日完全重合，不会随请求时刻漂移。
 *
 * 页面开着跨过零点时，定时器按新日界重拉，避免昨天的数挂在「今天」下面；
 * 从后台切回前台也重拉一次（后台标签页的定时器会被浏览器节流到不可靠）。
 *
 * 独立 try/catch：统计失败只让这一块显示不可用，不能把候选列表整页带成错误态。
 */
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { api } from '../api/client';
import AppButton from './AppButton.vue';

const props = defineProps<{ alias: string | null }>();

interface Usage {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  failed: number;
}
const EMPTY: Usage = { requests: 0, inputTokens: 0, outputTokens: 0, failed: 0 };

const byAlias = ref<Record<string, Usage>>({});
const loaded = ref(false);
const loading = ref(false);
const readFailed = ref(false);
const updatedAt = ref<Date | null>(null);

function todayRange(): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear(), m = now.getMonth(), d = now.getDate();
  const from = new Date(y, m, d, 0, 0, 0, 0);
  const to = new Date(y, m, d + 1, 0, 0, 0, 0);
  return { from: from.toISOString(), to: to.toISOString() };
}

/**
 * 一次拉全量 byAlias 而不是按当前别名查：切换别名时是纯本地取值，
 * 不必为每次点击发一次 /stats（那个端点要跑 5+ 个聚合）。
 */
async function load(): Promise<void> {
  loading.value = true;
  readFailed.value = false;
  try {
    const st = await api.stats(todayRange());
    const next: Record<string, Usage> = {};
    for (const a of st.byAlias) {
      next[a.alias] = {
        requests: a.requests,
        inputTokens: a.inputTokens,
        outputTokens: a.outputTokens,
        failed: a.failed,
      };
    }
    byAlias.value = next;
    updatedAt.value = new Date();
    loaded.value = true;
  } catch {
    readFailed.value = true;
  } finally {
    loading.value = false;
  }
}

const current = computed<Usage | null>(() => props.alias ? byAlias.value[props.alias] ?? null : null);
const view = computed<Usage>(() => current.value ?? EMPTY);
const totalTokens = computed(() => view.value.inputTokens + view.value.outputTokens);

/** 补一行全站合计：左侧不再逐行显示消耗后，至少还能看到今天整体烧了多少 */
const all = computed(() => {
  let tokens = 0, requests = 0;
  for (const u of Object.values(byAlias.value)) {
    tokens += u.inputTokens + u.outputTokens;
    requests += u.requests;
  }
  return { tokens, requests };
});

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}
function fmtTime(d: Date | null): string {
  return d ? d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '';
}

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
let day = '';
let timer: ReturnType<typeof setInterval> | null = null;
function onVisible(): void {
  if (document.visibilityState === 'visible') void load();
}

onMounted(() => {
  day = dayKey(new Date());
  void load();
  timer = setInterval(() => {
    const k = dayKey(new Date());
    if (k !== day) {
      day = k;
      void load();
    }
  }, 60_000);
  document.addEventListener('visibilitychange', onVisible);
});
onUnmounted(() => {
  if (timer !== null) clearInterval(timer);
  document.removeEventListener('visibilitychange', onVisible);
});
</script>

<template>
  <div class="usage" role="group" :aria-label="`${alias ?? ''} 当天消耗`">
    <div class="usage__head">
      <div class="usage__title">
        当天消耗
        <span class="usage__scope">00:00 起 · 只统计今天</span>
      </div>
      <div class="usage__tools">
        <span v-if="updatedAt" class="usage__stamp">更新于 {{ fmtTime(updatedAt) }}</span>
        <AppButton variant="subtle" :loading="loading" title="刷新当天消耗" @click="load">刷新</AppButton>
      </div>
    </div>

    <p v-if="readFailed && !loaded" class="usage__empty">消耗数据暂时读不到，候选列表不受影响。</p>
    <p v-else-if="!loaded" class="usage__empty">正在读取当天消耗…</p>
    <template v-else>
      <div class="usage__figures">
        <span class="usage__total mono">{{ fmt(totalTokens) }}<small> tok</small></span>
        <span class="usage__item">入 <b class="mono">{{ fmt(view.inputTokens) }}</b></span>
        <span class="usage__item">出 <b class="mono">{{ fmt(view.outputTokens) }}</b></span>
        <span class="usage__item">{{ view.requests }} 次请求</span>
        <span v-if="view.failed > 0" class="usage__item usage__item--fail">{{ view.failed }} 失败</span>
      </div>
      <p class="usage__foot">
        {{ current ? '当前别名的当天用量' : '这个别名今天还没有请求' }}
        <template v-if="all.requests > 0"> · 全部别名合计 {{ fmt(all.tokens) }} tok / {{ all.requests }} 次</template>
      </p>
    </template>
  </div>
</template>

<style scoped>
.usage {
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--elevated);
  padding: var(--s-4) var(--s-5);
  margin-bottom: var(--s-6);
}
.usage__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  margin-bottom: var(--s-3);
}
.usage__title { font-size: var(--t-sm); font-weight: 600; color: var(--fg); }
/*
 * 暗色下 --fg-4 是 #45455a，9px 时几乎读不出来 —— 而「只统计今天」
 * 正是这一块最不能被忽略的口径说明。提到 10px / --fg-2。
 */
.usage__scope { font-size: var(--t-xs); font-weight: 400; color: var(--fg-2); margin-left: var(--s-3); }
.usage__tools { display: flex; align-items: center; gap: var(--s-3); flex-shrink: 0; }
.usage__stamp { font-size: var(--t-xs); color: var(--fg-3); }

.usage__figures { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-5); }
.usage__total {
  font-size: var(--t-lg);
  font-weight: 600;
  color: var(--fg);
  font-variant-numeric: tabular-nums;
}
.usage__total small { font-size: var(--t-xs); font-weight: 400; color: var(--fg-3); }
.usage__item { font-size: var(--t-sm); color: var(--fg-2); }
.usage__item b { font-weight: 500; color: var(--fg); }
.usage__item--fail { color: var(--warn); }
.usage__foot { margin-top: var(--s-3); font-size: var(--t-xs); color: var(--fg-3); }
.usage__empty { font-size: var(--t-sm); color: var(--fg-2); }

.mono { font-family: var(--font); }
</style>
