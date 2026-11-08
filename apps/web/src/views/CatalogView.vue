<script setup lang="ts">
/**
 * 模型目录（对应原型 P11 / FR-27/28）。
 *
 * 页面上必须写清三件容易被误解的事：
 *  ① 目录是**只读展示**，选路只认 alias_bindings.real_model；
 *  ② 只增不删，下线的模型标 unavailable，人工/legacy 项永不被覆盖；
 *  ③ 刷新失败保留上一版快照，绝不清空。
 *
 * refresh 的 results 元素形状不统一（前置失败分支没有 added/conflicts），
 * 所以模板里一律用可选链 + 缺省值，不能假设字段一定存在。
 */
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError,
  type CatalogRowView, type CatalogRefreshResponse, type SyncRunView,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import DataTable, { type Column } from '../components/DataTable.vue';
import { toast } from '../state/ui';

const rows = ref<CatalogRowView[]>([]);
const runs = ref<SyncRunView[]>([]);
const lastRefresh = ref<CatalogRefreshResponse | null>(null);
const loading = ref(false);
const refreshing = ref(false);
const error = ref<string | null>(null);
const refreshError = ref<string | null>(null);

const columns: Column[] = [
  { key: 'realModel', label: '模型 ID', width: '1.6fr' },
  { key: 'displayName', label: '显示名', width: '1fr' },
  { key: 'accountName', label: '来源账户', width: '1fr' },
  { key: 'source', label: '来源', width: '100px' },
  { key: 'status', label: '状态', width: '100px' },
  { key: 'lastSeenAt', label: '最近见到', width: '1.2fr' },
];

const runColumns: Column[] = [
  { key: 'startedAt', label: '开始时间', width: '1.4fr' },
  { key: 'result', label: '结果', width: '90px' },
  { key: 'added', label: '新增', width: '80px', align: 'right' },
  { key: 'unchanged', label: '未变', width: '80px', align: 'right' },
  { key: 'unavailable', label: '下线', width: '80px', align: 'right' },
  { key: 'errorCode', label: '错误码', width: '1fr' },
];

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const [list, history] = await Promise.all([api.catalog(), api.catalogSyncRuns(20)]);
    rows.value = list.data;
    runs.value = history.data;
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

async function refresh(): Promise<void> {
  refreshing.value = true;
  refreshError.value = null;
  try {
    const result = await api.refreshCatalog();
    lastRefresh.value = result;
    await load();
    toast(
      `刷新完成：${result.summary.ok} 成功 / ${result.summary.failed} 失败（共 ${result.summary.total} 个账户）`,
      result.summary.failed > 0 ? 'bad' : 'ok'
    );
  } catch (e) {
    refreshError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    refreshing.value = false;
  }
}

/** 把每个账户返回的 conflicts（模型 id 数组）展平成一条「需复核」清单 */
const conflictIds = computed(() => {
  const out = new Set<string>();
  for (const r of lastRefresh.value?.results ?? []) {
    for (const id of r.conflicts ?? []) out.add(id);
  }
  return [...out];
});

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">模型目录</h1>
        <p class="page-sub">
          从已配置供应商的标准 <code>/v1/models</code> 拉取，<strong>只读展示</strong>。
          选路只认「智能路由」里的别名绑定；这里出现的模型不会自动进入候选。
        </p>
      </div>
      <div class="actions">
        <AppButton variant="ghost" :loading="loading" @click="load">刷新列表</AppButton>
        <AppButton variant="primary" :loading="refreshing" @click="refresh">拉取目录</AppButton>
      </div>
    </header>

    <div class="notice">
      <p>
        <strong>只增不删</strong>：上游不再列出的模型标为 <code>unavailable</code>，不物理删除；
        同 id 冲突保留人工值并列入「需复核」。<strong>失败保留上一版快照</strong>，不清空目录。
      </p>
    </div>

    <div v-if="refreshError" class="err" role="alert">拉取失败：{{ refreshError }}</div>

    <div v-if="lastRefresh" class="card result">
      <div class="result__head">
        <h2 class="section-title section-title--tight">本次拉取结果</h2>
        <span class="mono muted">
          {{ lastRefresh.summary.total }} 账户 · {{ lastRefresh.summary.ok }} 成功 · {{ lastRefresh.summary.failed }} 失败
        </span>
      </div>
      <div class="result__rows">
        <div v-for="(r, i) in lastRefresh.results" :key="`${r.accountPk}-${i}`" class="result__row">
          <span :class="['dot', r.ok ? 'dot--ok' : 'dot--bad']"></span>
          <span class="mono">{{ r.accountName ?? r.accountPk }}</span>
          <span class="muted">
            {{ r.ok
              ? `新增 ${r.added ?? 0} · 未变 ${r.unchanged ?? 0} · 下线 ${r.unavailable ?? 0}`
              : `${r.errorCode ?? 'failed'}：${r.message ?? '无详情'}` }}
          </span>
          <span v-if="r.latencyMs !== undefined" class="mono muted">{{ r.latencyMs }} ms</span>
        </div>
      </div>
      <div v-if="conflictIds.length > 0" class="conflicts">
        <p class="conflicts__title">需人工复核（上游与人工/历史项同 id，人工值已保留）</p>
        <div class="chips">
          <span v-for="id in conflictIds" :key="id" class="chip mono">{{ id }}</span>
        </div>
      </div>
    </div>

    <h2 class="section-title">目录（{{ rows.length }}）</h2>
    <DataTable
      :columns="columns"
      :rows="rows"
      row-key="catalogPk"
      :loading="loading"
      :error="error"
      empty-text="目录还是空的"
      empty-hint="点右上角「拉取目录」，或到智能路由手工新增绑定。"
      @retry="load"
    >
      <template #realModel="{ row }">
        <span class="mono">{{ (row as unknown as CatalogRowView).realModel }}</span>
      </template>
      <template #accountName="{ row }">
        <span class="muted">{{ (row as unknown as CatalogRowView).accountName ?? '—' }}</span>
      </template>
      <template #source="{ row }">
        <span class="mono muted">{{ (row as unknown as CatalogRowView).source }}</span>
      </template>
      <template #status="{ row }">
        <span :class="['tag', (row as unknown as CatalogRowView).status === 'active' ? 'tag--ok' : 'tag--bad']">
          {{ (row as unknown as CatalogRowView).status }}
        </span>
      </template>
      <template #lastSeenAt="{ row }">
        <span class="mono muted">{{ fmtTime((row as unknown as CatalogRowView).lastSeenAt) }}</span>
      </template>
    </DataTable>

    <h2 class="section-title">同步历史（最近 {{ runs.length }} 次）</h2>
    <DataTable
      :columns="runColumns"
      :rows="runs"
      row-key="runPk"
      :loading="loading"
      empty-text="还没有同步记录"
      empty-hint="每次拉取（含失败）都会留一条记录。"
    >
      <template #startedAt="{ row }">
        <span class="mono">{{ fmtTime((row as unknown as SyncRunView).startedAt) }}</span>
      </template>
      <template #result="{ row }">
        <span :class="['tag', (row as unknown as SyncRunView).result === 'ok' ? 'tag--ok' : 'tag--bad']">
          {{ (row as unknown as SyncRunView).result }}
        </span>
      </template>
      <template #errorCode="{ row }">
        <span class="mono muted">{{ (row as unknown as SyncRunView).errorCode ?? '—' }}</span>
      </template>
    </DataTable>
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 700px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }
code { font-family: var(--font); color: var(--neon); }
.actions { display: flex; gap: var(--s-3); }

.notice {
  padding: var(--s-5); margin-bottom: var(--s-6);
  background: var(--card); border: 1px solid var(--border); border-left: 3px solid var(--neon-dim);
  border-radius: var(--r-md); font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7;
}
.notice strong { color: var(--fg-2); }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.result { margin-bottom: var(--s-7); }
.result__head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s-5); }
.section-title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); margin: var(--s-8) 0 var(--s-5); }
.section-title--tight { margin: 0; font-size: var(--t-md); }
.result__rows { margin-top: var(--s-5); display: flex; flex-direction: column; gap: var(--s-3); }
.result__row { display: flex; align-items: center; gap: var(--s-4); font-size: var(--t-sm); }
.result__row > :last-child { margin-left: auto; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dot--ok { background: var(--ok); }
.dot--bad { background: var(--bad); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }

.conflicts { margin-top: var(--s-5); padding-top: var(--s-5); border-top: 1px solid var(--border); }
.conflicts__title { font-size: var(--t-sm); color: var(--warn); margin-bottom: var(--s-3); }
.chips { display: flex; flex-wrap: wrap; gap: var(--s-3); }
.chip { padding: 2px var(--s-4); border: 1px solid var(--warn); border-radius: var(--r-sm); color: var(--warn); font-size: var(--t-sm); }

.tag { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); }
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--bad { color: var(--bad); border-color: var(--bad); }

.err { padding: var(--s-5); margin-bottom: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); font-size: var(--t-sm); }
</style>
