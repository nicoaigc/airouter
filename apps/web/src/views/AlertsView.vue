<script setup lang="ts">
/**
 * 告警（对应原型 P7 / FR-20）。
 *
 * 必须在使用者面前说清楚：告警是**查询时从日志派生**的，
 * 不是状态机 —— 没有"已确认 / 已恢复 / 已静音"，窗口一变列表就变。
 * 若做成可勾选消除的列表，会让人误以为处理过就不再出现。
 */
import { onMounted, ref, computed } from 'vue';
import { api, ApiError, type AlertsResponse, type AlertSeverity } from '../api/client';
import AppButton from '../components/AppButton.vue';

const data = ref<AlertsResponse | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
const windowKey = ref<'1h' | '24h' | '7d'>('24h');
const severityFilter = ref<'all' | AlertSeverity>('all');

const WINDOWS: Record<'1h' | '24h' | '7d', { label: string; ms: number }> = {
  '1h': { label: '1 小时', ms: 3600_000 },
  '24h': { label: '24 小时', ms: 24 * 3600_000 },
  '7d': { label: '7 天', ms: 7 * 24 * 3600_000 },
};

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    // 后端对非法日期是"静默回退默认窗口"，所以这里用 Date 生成，不手填字符串。
    const now = Date.now();
    data.value = await api.alerts({
      from: new Date(now - WINDOWS[windowKey.value].ms).toISOString(),
      to: new Date(now).toISOString(),
    });
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function setWindow(k: '1h' | '24h' | '7d'): void {
  windowKey.value = k;
  void load();
}

const visible = computed(() => {
  const all = data.value?.alerts ?? [];
  return severityFilter.value === 'all'
    ? all
    : all.filter((a) => a.severity === severityFilter.value);
});

const SEVERITY_LABEL: Record<AlertSeverity, string> = {
  critical: '严重', warning: '警告', info: '提示',
};

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function fmtRate(v: number | null): string {
  return v === null ? '—' : `${(v * 100).toFixed(1)}%`;
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">告警</h1>
        <p class="page-sub">
          按当前时间窗从请求日志<strong>派生</strong>。没有状态机、没有"已恢复"——
          窗口改变或数据被清理后，列表随之改变。
        </p>
      </div>
      <div class="win">
        <button
          v-for="(w, k) in WINDOWS"
          :key="k"
          :class="['win__btn', { 'is-active': windowKey === k }]"
          @click="setWindow(k)"
        >{{ w.label }}</button>
        <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
      </div>
    </header>

    <div v-if="error" class="err" role="alert">
      <p>加载失败：{{ error }}</p>
      <AppButton variant="ghost" @click="load">重试</AppButton>
    </div>

    <div v-else-if="loading && !data" class="hint">正在加载…</div>

    <template v-else-if="data">
      <div class="kpi-grid">
        <div class="card kpi">
          <p class="card__label">告警总数</p>
          <p class="kpi__value">{{ data.summary.total }}</p>
        </div>
        <div class="card kpi">
          <p class="card__label">严重</p>
          <p class="kpi__value kpi__value--bad">{{ data.summary.critical }}</p>
        </div>
        <div class="card kpi">
          <p class="card__label">警告</p>
          <p class="kpi__value kpi__value--warn">{{ data.summary.warning }}</p>
        </div>
        <div class="card kpi">
          <p class="card__label">窗口成功率</p>
          <p class="kpi__value">{{ fmtRate(data.basis.successRate) }}</p>
          <p class="card__hint">共 {{ data.basis.totalRequests }} 次请求</p>
        </div>
      </div>

      <div class="toolbar">
        <label class="filter">
          <span class="filter__label">级别</span>
          <select v-model="severityFilter" class="input input--sm">
            <option value="all">全部</option>
            <option value="critical">严重</option>
            <option value="warning">警告</option>
            <option value="info">提示</option>
          </select>
        </label>
        <span class="toolbar__count">{{ visible.length }} 条</span>
        <span class="toolbar__range mono">{{ fmtTime(data.from) }} — {{ fmtTime(data.to) }}</span>
      </div>

      <div v-if="visible.length === 0" class="card empty">
        <p class="empty__title">当前窗口没有{{ severityFilter === 'all' ? '' : '该级别的' }}告警</p>
        <p class="card__hint">没有告警不等于一切正常：先确认窗口内有请求（上方「共 N 次请求」）。</p>
      </div>

      <div v-else class="alerts">
        <article
          v-for="(a, i) in visible"
          :key="`${a.kind}-${i}`"
          :class="['card alert', `alert--${a.severity}`]"
        >
          <div class="alert__head">
            <span :class="['badge', `badge--${a.severity}`]">{{ SEVERITY_LABEL[a.severity] }}</span>
            <span class="mono muted">{{ a.kind }}</span>
          </div>
          <p class="alert__msg">{{ a.message }}</p>
          <p v-if="a.hint" class="alert__hint">{{ a.hint }}</p>
        </article>
      </div>

      <h2 class="section-title">判定依据</h2>
      <div class="card">
        <p class="card__hint">
          阈值由后端固定：5xx ≥ 1 条即严重；成功率 &lt; 95% 警告、&lt; 80% 严重；
          429 ≥ 5 次警告；单一 4xx ≥ 10 次提示。
        </p>
        <div class="status-list">
          <div v-for="(s, i) in data.basis.byStatus" :key="i" class="status-row">
            <span class="mono">{{ s.statusCode ?? '未知' }}</span>
            <span class="mono muted">{{ s.count }} 次</span>
          </div>
          <p v-if="data.basis.byStatus.length === 0" class="hint">窗口内无状态码样本。</p>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 680px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }

.win { display: flex; gap: var(--s-3); align-items: center; }
.win__btn {
  height: 30px; padding: 0 var(--s-4); border-radius: var(--r-md);
  border: 1px solid var(--border-light); background: transparent;
  color: var(--fg-3); font-family: inherit; font-size: var(--t-sm); cursor: pointer;
}
.win__btn.is-active { color: var(--neon); border-color: var(--neon-dim); background: color-mix(in srgb, var(--neon) 10%, transparent); }
.win__btn:focus-visible { outline: 2px solid var(--neon); outline-offset: 1px; }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__label { font-size: var(--t-2xs); letter-spacing: 0.1em; color: var(--fg-4); text-transform: uppercase; }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }

.kpi-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: var(--s-5); margin-bottom: var(--s-7); }
.kpi__value { font-size: var(--t-3xl); font-weight: 600; color: var(--fg); margin-top: var(--s-3); }
.kpi__value--bad { color: var(--bad); }
.kpi__value--warn { color: var(--warn); }

.toolbar { display: flex; align-items: flex-end; gap: var(--s-5); margin-bottom: var(--s-5); }
.filter { display: flex; flex-direction: column; gap: var(--s-2); }
.filter__label { font-size: var(--t-2xs); color: var(--fg-4); letter-spacing: 0.06em; }
.input {
  height: 30px; padding: 0 var(--s-4); border-radius: var(--r-md);
  border: 1px solid var(--border-light); background: var(--elevated);
  color: var(--fg); font-family: inherit; font-size: var(--t-sm);
}
.input:focus-visible { outline: 2px solid var(--neon); outline-offset: -1px; }
.toolbar__count { font-size: var(--t-sm); color: var(--fg-3); }
.toolbar__range { margin-left: auto; font-size: var(--t-sm); color: var(--fg-4); }
.mono { font-family: var(--font); }
.muted { color: var(--fg-4); }

.empty { text-align: center; padding: var(--s-9); }
.empty__title { font-size: var(--t-md); color: var(--fg-2); margin-bottom: var(--s-3); }

.alerts { display: flex; flex-direction: column; gap: var(--s-4); }
.alert { border-left: 3px solid var(--border-light); }
.alert--critical { border-left-color: var(--bad); }
.alert--warning { border-left-color: var(--warn); }
.alert--info { border-left-color: var(--info); }
.alert__head { display: flex; align-items: center; gap: var(--s-4); font-size: var(--t-sm); }
.badge { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); }
.badge--critical { color: var(--bad); border-color: var(--bad); }
.badge--warning { color: var(--warn); border-color: var(--warn); }
.badge--info { color: var(--info); border-color: var(--info); }
.alert__msg { font-size: var(--t-md); color: var(--fg); margin-top: var(--s-4); line-height: 1.6; }
.alert__hint { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-3); line-height: 1.6; }

.section-title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); margin: var(--s-8) 0 var(--s-5); }
.status-list { display: grid; grid-template-columns: repeat(4, 1fr); gap: var(--s-3); margin-top: var(--s-5); }
.status-row { display: flex; justify-content: space-between; padding: var(--s-3) var(--s-4); background: var(--elevated); border-radius: var(--r-sm); font-size: var(--t-sm); }

.err { display: flex; align-items: center; justify-content: space-between; gap: var(--s-5); padding: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); }
.hint { font-size: var(--t-sm); color: var(--fg-4); }
</style>
