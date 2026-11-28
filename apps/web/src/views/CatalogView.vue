<script setup lang="ts">
/**
 * 模型目录（对应原型 P11 / FR-27/28）。
 *
 * 页面上必须写清三件容易被误解的事：
 *  ① 目录可以手填：供应商没有 /v1/models（如火山 Agent Plan 企业版）时
 *     直接登记真实模型 ID；选路仍然只认 alias_bindings.real_model。
 *  ② 人工项标 source=manual，自动刷新永不覆盖；同 id 会进「需复核」。
 *  ③ 刷新失败保留上一版快照，绝不清空。
 *
 * refresh 的 results 元素形状不统一（前置失败分支没有 added/conflicts），
 * 所以模板里一律用可选链 + 缺省值，不能假设字段一定存在。
 */
import { onMounted, ref, computed, watch } from 'vue';
import {
  api, ApiError,
  type CatalogRowView, type CatalogRefreshResponse, type SyncRunView, type AccountRow,
} from '../api/client';
import {
  addManualCatalogEntry, clearUnavailableCatalog, removeCatalogEntry,
} from '../api/catalog-admin';
import AppButton from '../components/AppButton.vue';
import AppSelect from '../components/AppSelect.vue';
import DataTable, { type Column } from '../components/DataTable.vue';
import { confirm, toast } from '../state/ui';

const rows = ref<CatalogRowView[]>([]);
const runs = ref<SyncRunView[]>([]);
const suppliers = ref<AccountRow[]>([]);
const lastRefresh = ref<CatalogRefreshResponse | null>(null);
const loading = ref(false);
const refreshing = ref(false);
const error = ref<string | null>(null);
const refreshError = ref<string | null>(null);
const clearing = ref(false);

/** 每页行数。目录动辄几百条，一次铺满既难扫读也难定位到某一行。 */
const PAGE_SIZE = 30;
const page = ref(1);

/** 筛选条件。用 `''` 代表"全部"，与 AppSelect 的 value 类型保持一致。 */
const filterStatus = ref('');
const searchQuery = ref('');

/* 手动登记弹窗 */
const formOpen = ref(false);
const form = ref({ accountPk: '', realModel: '', displayName: '' });
const saving = ref(false);
const formError = ref<string | null>(null);

const columns: Column[] = [
  { key: 'realModel', label: '模型 ID', width: '1.6fr' },
  { key: 'displayName', label: '显示名', width: '1fr' },
  { key: 'accountName', label: '来源账户', width: '1fr' },
  { key: 'source', label: '来源', width: '100px' },
  { key: 'status', label: '状态', width: '100px' },
  { key: 'lastSeenAt', label: '最近见到', width: '1.2fr' },
  { key: 'actions', label: '操作', width: '80px', align: 'right' },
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
    const [list, history, accs] = await Promise.all([
      api.catalog(), api.catalogSyncRuns(20), api.listSuppliers(),
    ]);
    rows.value = list.data;
    runs.value = history.data;
    suppliers.value = accs;
    // 清理/刷新后条目可能变少，把页码收回有效范围，避免停在一页空白上
    page.value = Math.min(page.value, pageCount.value);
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
      `刷新完成：${result.summary.ok} 成功 / ${result.summary.skipped} 跳过 / ${result.summary.failed} 失败`
      + `（共 ${result.summary.total} 个账户）`,
      result.summary.failed > 0 ? 'bad' : 'ok'
    );
  } catch (e) {
    refreshError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    refreshing.value = false;
  }
}

/** 把每个账户返回的 conflicts（模型 id 数组）展平成一条「需复核」清单 */
/**
 * 来源筛选（D-67）。
 *
 * ── "来源"取账户而不是 `source` 字段 ──
 * `source` 当前恒为 `discovered`（全部来自拉取），没有区分度。
 * 而使用者想问的是"这个模型是哪个供应商给的" —— 那是账户维度。
 * 用账户名当选项：它已经是人能读懂的标签（`Astudio3043`），
 * 而 providerType 那种 `plugin:astudio` 还要再翻译一次。
 *
 * 空字符串代表"全部"。用 `''` 而不是 `null`：AppSelect 的 value 是 string，
 * 混进 null 会让类型在 v-model 上传导成 `string | null`，各处都要判空。
 */
const filterAccount = ref('');

/** 表单的账户下拉：即使该账户目录还是空的也要能选到（火山就是这种情况） */
const supplierOptions = computed(() => suppliers.value.map((s) => ({
  value: s.accountPk,
  label: `${s.name}${s.status === 'active' ? '' : '（停用）'}`,
})));

function openCreate(): void {
  form.value = {
    accountPk: suppliers.value.find((s) => s.status === 'active')?.accountPk ?? '',
    realModel: '',
    displayName: '',
  };
  formError.value = null;
  formOpen.value = true;
}

async function submitForm(): Promise<void> {
  formError.value = null;
  saving.value = true;
  try {
    await addManualCatalogEntry({
      accountPk: form.value.accountPk,
      realModel: form.value.realModel.trim(),
      ...(form.value.displayName.trim() ? { displayName: form.value.displayName.trim() } : {}),
    });
    formOpen.value = false;
    toast('已登记，可到「智能路由」把它加入候选', 'ok');
    await load();
  } catch (e) {
    formError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    saving.value = false;
  }
}

async function remove(row: CatalogRowView): Promise<void> {
  const ok = await confirm({
    title: '撤销这个目录条目？',
    detail: `将从目录移除 ${row.realModel}。已有的别名绑定不受影响，但新建候选里不会再出现它。`,
    confirmText: '撤销',
    danger: true,
  });
  if (!ok) return;
  try {
    await removeCatalogEntry(row.accountPk, row.catalogPk);
    toast('已撤销', 'ok');
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

/** 一键清除全部不可用条目。范围是所有账户，确认框里必须写清楚。 */
async function clearUnavailable(): Promise<void> {
  const count = unavailableCount.value;
  if (count === 0) return;
  const ok = await confirm({
    title: '清除全部不可用模型？',
    detail: `将从所有账户的目录中移除 ${count} 个不可用条目。已有的别名绑定不受影响；`
      + '若上游之后重新列出该模型，下次拉取会自动加回。',
    confirmText: '清除',
    danger: true,
  });
  if (!ok) return;
  clearing.value = true;
  try {
    const { removed } = await clearUnavailableCatalog();
    toast(`已清除 ${removed} 个不可用条目`, 'ok');
    page.value = 1;
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  } finally {
    clearing.value = false;
  }
}

const accountOptions = computed(() => {
  const names = new Set<string>();
  for (const r of rows.value) {
    if (r.accountName) names.add(r.accountName);
  }
  return [
    { value: '', label: `全部账户（${rows.value.length}）` },
    ...[...names].sort().map((n) => ({
      value: n,
      label: `${n}（${rows.value.filter((r) => r.accountName === n).length}）`,
    })),
  ];
});

const unavailableCount = computed(() =>
  rows.value.filter((r) => r.status === 'unavailable').length,
);

/** 状态选项带数量，让"有几条不可用"在筛选之前就可见 */
const statusOptions = computed(() => [
  { value: '', label: `全部状态（${rows.value.length}）` },
  { value: 'active', label: `可用（${rows.value.filter((r) => r.status === 'active').length}）` },
  { value: 'unavailable', label: `不可用（${unavailableCount.value}）` },
]);

/**
 * 多条件筛选：账户 + 状态 + 模型 ID 模糊匹配。
 *
 * ID 搜索大小写不敏感（模型 ID 常混着大小写，如 gpt-4o / Ark-Code-Latest），
 * 用 includes 子串而不是正则 —— 用户输入 `[` 或 `*` 不该把页面搞崩。
 */
const filteredRows = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  return rows.value.filter((r) =>
    (filterAccount.value === '' || r.accountName === filterAccount.value)
    && (filterStatus.value === '' || r.status === filterStatus.value)
    && (q === '' || r.realModel.toLowerCase().includes(q)),
  );
});

const pageCount = computed(() => Math.max(1, Math.ceil(filteredRows.value.length / PAGE_SIZE)));

/** DataTable 只吃当前页这份；总数与筛选计数都用 filteredRows，不用它 */
const pagedRows = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE;
  return filteredRows.value.slice(start, start + PAGE_SIZE);
});

function goPage(next: number): void {
  const clamped = Math.min(Math.max(1, next), pageCount.value);
  if (clamped !== page.value) page.value = clamped;
}

/** 任一筛选条件变化都回到第 1 页 —— 停在第 7 页再改筛选只会看到空白 */
watch([filterAccount, filterStatus, searchQuery], () => { page.value = 1; });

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
          从已配置供应商的标准 <code>/v1/models</code> 拉取；没有该接口的供应商可<strong>手动登记</strong>模型 ID。
          选路只认「智能路由」里的别名绑定；这里出现的模型需要加入候选才会被使用。
        </p>
      </div>
      <div class="actions">
        <AppButton
          variant="subtle"
          class="danger-text"
          :loading="clearing"
          :disabled="unavailableCount === 0"
          :title="unavailableCount === 0 ? '当前没有不可用条目' : '清除所有账户的不可用条目'"
          @click="clearUnavailable"
        >清除不可用（{{ unavailableCount }}）</AppButton>
        <AppButton variant="ghost" :loading="loading" @click="load">刷新列表</AppButton>
        <AppButton variant="primary" :loading="refreshing" @click="refresh">拉取目录</AppButton>
        <AppButton variant="subtle" @click="openCreate">手动登记</AppButton>
      </div>
    </header>

    <div class="notice">
      <p>
        <strong>自动拉取只增不删</strong>：上游不再列出的模型标为 <code>unavailable</code>；
        人工登记（<code>source=manual</code>）永不被刷新覆盖，同 id 冲突列入「需复核」。
        <strong>纯人工目录自动跳过</strong>：目录里只有人工条目、没有拉取条目的账户（如火山）不再请求
        <code>/v1/models</code>，记为「跳过」而非报错；混合目录仍照常拉取。
        <strong>失败保留上一版快照</strong>，不清空目录。撤销条目请用行末的「撤销」。
        目录支持按状态/账户筛选、按模型 ID 搜索与分页；「清除不可用」会移除<strong>所有账户</strong>的不可用条目，不影响别名绑定。
      </p>
    </div>

    <div v-if="refreshError" class="err" role="alert">拉取失败：{{ refreshError }}</div>

    <div v-if="lastRefresh" class="card result">
      <div class="result__head">
        <h2 class="section-title section-title--tight">本次拉取结果</h2>
        <span class="mono muted">
          {{ lastRefresh.summary.total }} 账户 · {{ lastRefresh.summary.ok }} 成功 · {{ lastRefresh.summary.skipped }} 跳过 · {{ lastRefresh.summary.failed }} 失败
        </span>
      </div>
      <div class="result__rows">
        <div v-for="(r, i) in lastRefresh.results" :key="`${r.accountPk}-${i}`" class="result__row">
          <span :class="['dot', r.skipped ? 'dot--skip' : r.ok ? 'dot--ok' : 'dot--bad']"></span>
          <span class="mono">{{ r.accountName ?? r.accountPk }}</span>
          <span class="muted">
            {{ r.skipped
              ? `跳过：${r.message ?? '目录为人工维护，无需拉取'}`
              : r.ok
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

    <div class="cat-head">
      <h2 class="section-title">
        目录（{{ filteredRows.length }}<template v-if="filteredRows.length !== rows.length"> / {{ rows.length }}</template>）
      </h2>
      <div class="cat-filter">
        <input
          v-model="searchQuery"
          class="input input--sm cat-filter__search"
          type="search"
          placeholder="搜索模型 ID…"
          aria-label="按模型 ID 模糊搜索"
        />
        <AppSelect
          :model-value="filterStatus"
          :options="statusOptions"
          size="sm"
          aria-label="按状态筛选"
          @update:model-value="(v) => (filterStatus = String(v))"
        />
        <AppSelect
          :model-value="filterAccount"
          :options="accountOptions"
          size="sm"
          aria-label="按来源账户筛选"
          @update:model-value="(v) => (filterAccount = String(v))"
        />
      </div>
    </div>
    <DataTable
      :columns="columns"
      :rows="pagedRows"
      row-key="catalogPk"
      :loading="loading"
      :error="error"
      :empty-text="filteredRows.length === 0 && rows.length > 0 ? '没有符合条件的条目' : '目录还是空的'"
      :empty-hint="filteredRows.length === 0 && rows.length > 0
        ? '试试清空搜索词，或把状态/账户筛选改回「全部」。'
        : '点右上角「拉取目录」，或到智能路由手工新增绑定。'"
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
      <template #actions="{ row }">
        <AppButton
          variant="subtle"
          class="danger-text"
          @click="remove(row as unknown as CatalogRowView)"
        >撤销</AppButton>
      </template>
    </DataTable>

    <nav v-if="pageCount > 1" class="pager" aria-label="目录分页">
      <span class="pager__info">
        第 {{ (page - 1) * PAGE_SIZE + 1 }}–{{ Math.min(page * PAGE_SIZE, filteredRows.length) }} 条
        · 共 {{ filteredRows.length }} 条 / {{ pageCount }} 页
      </span>
      <div class="pager__btns">
        <AppButton variant="ghost" :disabled="page <= 1 || loading" @click="goPage(1)">首页</AppButton>
        <AppButton variant="ghost" :disabled="page <= 1 || loading" @click="goPage(page - 1)">上一页</AppButton>
        <span class="pager__now mono">{{ page }} / {{ pageCount }}</span>
        <AppButton
          variant="ghost"
          :disabled="page >= pageCount || loading" @click="goPage(page + 1)"
        >下一页</AppButton>
        <AppButton
          variant="ghost"
          :disabled="page >= pageCount || loading" @click="goPage(pageCount)"
        >末页</AppButton>
      </div>
    </nav>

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

    <!-- 手动登记 -->
    <div v-if="formOpen" class="overlay" @click.self="formOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="手动登记模型">
        <h2 class="dialog__title">手动登记模型</h2>
        <p class="dialog__hint">
          适用于没有 <code>/v1/models</code> 的供应商。模型 ID 填上游真实名称，
          登记后到「智能路由」把它加入候选即可使用。
        </p>

        <label class="field">
          <span class="field__label">供应商账户</span>
          <AppSelect
            :model-value="form.accountPk"
            :options="supplierOptions"
            aria-label="选择供应商账户"
            @update:model-value="(v) => (form.accountPk = String(v))"
          />
        </label>

        <label class="field">
          <span class="field__label">真实模型 ID</span>
          <input v-model="form.realModel" class="input" placeholder="如 ark-code-latest" />
        </label>

        <label class="field">
          <span class="field__label">显示名（可留空）</span>
          <input v-model="form.displayName" class="input" placeholder="默认与模型 ID 相同" />
        </label>

        <div v-if="formError" class="form-err" role="alert">{{ formError }}</div>

        <div class="dialog__actions">
          <AppButton variant="ghost" @click="formOpen = false">取消</AppButton>
          <AppButton
            variant="primary"
            :loading="saving"
            :disabled="!form.accountPk || !form.realModel.trim()"
            @click="submitForm"
          >登记</AppButton>
        </div>
      </div>
    </div>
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
.dot--skip { background: var(--fg-4); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }

.conflicts { margin-top: var(--s-5); padding-top: var(--s-5); border-top: 1px solid var(--border); }
.conflicts__title { font-size: var(--t-sm); color: var(--warn); margin-bottom: var(--s-3); }
.chips { display: flex; flex-wrap: wrap; gap: var(--s-3); }
.chip { padding: 2px var(--s-4); border: 1px solid var(--warn); border-radius: var(--r-sm); color: var(--warn); font-size: var(--t-sm); }

.tag { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); }
/* 目录区头：标题与筛选同一行，筛选靠右 —— 它是对列表的修饰，不是主操作 */
.cat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-5);
  margin-bottom: var(--s-4);
}
.cat-head .section-title { margin: 0; }
.cat-filter { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: var(--s-3); }
.cat-filter__search { width: 200px; }
/* 两个下拉不用等宽：账户名长短不一，窄屏下也不该把标题挤没 */
.cat-filter :deep(.sel) { width: 148px; }

/* 分页：与日志页同一套语言 —— 信息在左，翻页操作在右 */
.pager {
  display: flex; align-items: center; justify-content: space-between;
  gap: var(--s-5); margin-top: var(--s-5);
}
.pager__info { font-size: var(--t-sm); color: var(--fg-4); }
.pager__btns { display: flex; align-items: center; gap: var(--s-2); }
.pager__now { font-size: var(--t-sm); color: var(--fg-2); min-width: 54px; text-align: center; }

.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--bad { color: var(--bad); border-color: var(--bad); }

.err { padding: var(--s-5); margin-bottom: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); font-size: var(--t-sm); }
.danger-text { color: var(--bad); }

.overlay {
  position: fixed; inset: 0; background: rgb(0 0 0 / 0.6);
  display: flex; align-items: center; justify-content: center;
  z-index: 150; padding: var(--s-8);
}
.dialog {
  width: 100%; max-width: 480px; background: var(--card);
  border: 1px solid var(--border-light); border-radius: var(--r-xl); padding: var(--s-8);
}
.dialog__title { font-size: var(--t-lg); font-weight: 600; margin-bottom: var(--s-4); }
.dialog__hint { font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7; margin-bottom: var(--s-6); }
.dialog__actions { display: flex; justify-content: flex-end; gap: var(--s-4); margin-top: var(--s-8); }
.field { display: block; margin-bottom: var(--s-5); }
.field__label { display: block; font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-3); }
.field :deep(.sel) { width: 100%; }
.form-err {
  font-size: var(--t-sm); color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md); padding: var(--s-4); margin-top: var(--s-4);
}
</style>
