<script setup lang="ts">
/**
 * 系统配置（对应原型 P9 / FR-06 / FR-21 / NFR-10）。
 *
 * 三条不可含糊的语义，界面上必须写清楚：
 *  ① 导出包**只含掩码与指纹**，没有明文密钥，拿到文件也不能直接用来调上游；
 *  ② dry-run 是**零写入**预览，apply 才写，且冲突项跳过不覆盖；
 *  ③ 两个是独立端点，不是一个接口加个 dryRun 布尔参数 ——
 *     后者极易因为前端忘传而变成"点预览直接改库"。
 */
import { computed, onMounted, ref } from 'vue';
import {
  api, ApiError,
  type ExportBundle, type DryRunResult, type ApplyResponse,
  type OperationTrace, type RetentionStatus, type RateLimitState, type RetentionCleanup,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import AppFilePicker from '../components/AppFilePicker.vue';
import DataTable, { type Column } from '../components/DataTable.vue';
import { toast, confirm } from '../state/ui';

const bundleText = ref('');
const parseError = ref<string | null>(null);
const dryRun = ref<DryRunResult | null>(null);
const applyResult = ref<ApplyResponse | null>(null);
const busy = ref(false);
const actionError = ref<string | null>(null);

/**
 * 操作留痕分页（D-67）。默认每页 10 条。
 *
 * ── 为什么必须分页而不是"一次拉 200 条" ──
 * 留痕只增不减，页面原先固定拉 50 条并表现得像"全部"。
 * 200 条之后的内容永远看不到 —— 与 D-56 修的请求日志是同一个病。
 *
 * 每页 10 条：留痕是**排查用的短列表**，一屏能扫完比一次给更多更有用；
 * 真要翻历史就用页码跳。
 */
const TRACE_PAGE_SIZE = 10;
const traces = ref<OperationTrace[]>([]);
const traceTotal = ref(0);
const tracePage = ref(0);
const traceLoading = ref(false);
const traceError = ref<string | null>(null);

/** 总页数；至少 1 页，避免空列表时显示"第 1 / 0 页" */
const tracePageCount = computed(() => Math.max(1, Math.ceil(traceTotal.value / TRACE_PAGE_SIZE)));

async function loadTraces(): Promise<void> {
  traceLoading.value = true;
  traceError.value = null;
  try {
    const r = await api.operationTraces(TRACE_PAGE_SIZE, tracePage.value * TRACE_PAGE_SIZE);
    traces.value = r.data;
    traceTotal.value = r.meta?.total ?? r.data.length;
    /**
     * 删到最后一页之后（比如数据被清理）时回退一页。
     * 不处理的话会停在一个空页上，而使用者以为"留痕被清空了"。
     */
    if (traces.value.length === 0 && tracePage.value > 0) {
      tracePage.value = Math.max(0, tracePageCount.value - 1);
      await loadTraces();
    }
  } catch (e) {
    traceError.value = errText(e);
  } finally {
    traceLoading.value = false;
  }
}

function gotoPage(n: number): void {
  const next = Math.min(Math.max(0, n), tracePageCount.value - 1);
  if (next === tracePage.value) return;
  tracePage.value = next;
  void loadTraces();
}
const retention = ref<RetentionStatus | null>(null);
const rateLimit = ref<RateLimitState | null>(null);
const cleanupResult = ref<RetentionCleanup | null>(null);
const loading = ref(false);

const traceColumns: Column[] = [
  { key: 'atUtc', label: '时间', width: '1.2fr' },
  { key: 'action', label: '动作', width: '1fr' },
  { key: 'target', label: '目标', width: '1.4fr' },
  { key: 'result', label: '结果', width: '90px' },
];

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

async function load(): Promise<void> {
  loading.value = true;
  // 三个数据源彼此独立：一个挂掉不该让另外两块变空白。
  const [r, l] = await Promise.allSettled([api.retention(), api.rateLimit()]);
  if (r.status === 'fulfilled') retention.value = r.value;
  if (l.status === 'fulfilled') rateLimit.value = l.value;
  loading.value = false;
  /** 留痕独立加载：它有分页状态，不该被"刷新整页"重置到第一页 */
  await loadTraces();
}

onMounted(load);

/** 下载用前端 Blob：后端 Content-Disposition 已经给了文件名，这里保持一致的前缀。 */
function download(bundle: ExportBundle): void {
  const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `airouter-config-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function exportBundle(): Promise<void> {
  busy.value = true;
  actionError.value = null;
  try {
    const bundle = await api.exportConfig();
    download(bundle);
    toast(`已导出 ${bundle.accounts.length} 个账户 / ${bundle.aliases.length} 个别名（不含明文密钥）`, 'ok');
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

/**
 * 接收 AppFilePicker 交出的 File。
 *
 * 签名从 `(event: Event)` 改成 `(file: File)`：非原生文件选择由组件
 * 内部持有原生 input，调用方不再需要自己去 `event.target.files` 里挖 ——
 * 那个写法每处都要处理 `files?.[0]` 与 input 的类型断言。
 * `fileName` 单独记一份，用于在按钮旁显示当前选中项（File 对象没有稳定可展示名）。
 */
const pickedFileName = ref('');

async function onFile(file: File): Promise<void> {
  /* 清除动作会传 undefined，此时只清状态 */
  if (!file) {
    pickedFileName.value = '';
    return;
  }
  pickedFileName.value = file.name;
  bundleText.value = await file.text();
  dryRun.value = null;
  applyResult.value = null;
  parseError.value = null;
}

/** 每次提交前重新校验，不信任上一次 dry-run 时留在内存里的结果。 */
function readBundle(): ExportBundle | null {
  parseError.value = null;
  if (!bundleText.value.trim()) {
    parseError.value = '请先选择导出文件，或把 JSON 粘贴到下方文本框。';
    return null;
  }
  let v: unknown;
  try {
    v = JSON.parse(bundleText.value);
  } catch {
    parseError.value = 'JSON 解析失败：文件可能不是完整的导出包。';
    return null;
  }
  const b = v as Partial<ExportBundle>;
  if (b.formatVersion !== 1 || !Array.isArray(b.accounts) || !Array.isArray(b.aliases)) {
    parseError.value = '不是有效的导出包：需要 formatVersion = 1，且 accounts / aliases 都是数组。';
    return null;
  }
  return b as ExportBundle;
}

async function preview(): Promise<void> {
  const bundle = readBundle();
  if (!bundle) return;
  busy.value = true;
  actionError.value = null;
  applyResult.value = null;
  try {
    dryRun.value = await api.importDryRun(bundle);
    toast('预览完成，未写入任何数据', 'ok');
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function apply(): Promise<void> {
  const bundle = readBundle();
  if (!bundle) return;
  const ok = await confirm({
    title: '确认应用导入？',
    detail: '将按预览计划写入配置；同名冲突项一律跳过、不覆盖现有数据。此操作不可撤销。',
    confirmText: '应用',
  });
  if (!ok) return;
  busy.value = true;
  actionError.value = null;
  try {
    applyResult.value = await api.importApply(bundle);
    dryRun.value = null;
    await load();
    toast('导入完成', 'ok');
  } catch (e) {
    actionError.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function cleanup(): Promise<void> {
  const ok = await confirm({
    title: '立即清理超期或超量数据？',
    detail: '会按「保留天数 / 日志行数上限」中先触发的阈值，删除请求日志与对应的分钟聚合，不可恢复。服务每 1 分钟也会自动清理。',
    confirmText: '清理',
    danger: true,
  });
  if (!ok) return;
  try {
    cleanupResult.value = await api.cleanupRetention();
    await load();
    toast('清理完成', 'ok');
  } catch (e) {
    actionError.value = errText(e);
  }
}

async function reloadLimiter(): Promise<void> {
  try {
    const r = await api.reloadRateLimit();
    await load();
    toast(`已重建 ${r.reloaded} 条限流策略`, 'ok');
  } catch (e) {
    actionError.value = errText(e);
  }
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

/** 日志容量占比：给一条可见的进度条，别让使用者靠猜知道"离上限还有多远"。 */
const capRatio = computed(() => {
  const r = retention.value;
  if (!r || r.maxLogRows <= 0) return 0;
  return Math.min(100, Math.round((r.totalLogs / r.maxLogRows) * 100));
});

const triggerText = (t: 'time' | 'rows'): string =>
  t === 'rows' ? '行数上限' : '保留天数';
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">系统配置</h1>
        <p class="page-sub">配置迁移、操作留痕、数据保留与限流策略。</p>
      </div>
      <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
    </header>

    <div v-if="actionError" class="err" role="alert">{{ actionError }}</div>

    <div class="grid-2">
      <!-- 导出 -->
      <div class="card">
        <h2 class="card__title">导出配置</h2>
        <p class="card__body">
          导出账户、别名绑定与供应商类型。<strong>不含明文上游 Key</strong> ——
          只有掩码与指纹，拿到文件仍需重新录入密钥才能用。
        </p>
        <AppButton variant="primary" :loading="busy" @click="exportBundle">导出 JSON</AppButton>
      </div>

      <!-- 导入 -->
      <div class="card">
        <h2 class="card__title">导入配置</h2>
        <p class="card__body">
          先 <strong>预览（dry-run，零写入）</strong>，确认计划后再应用。
          同名冲突跳过、不覆盖；重复执行不会产生重复数据。
        </p>
        <div class="file-row">
          <AppFilePicker
            :file-name="pickedFileName"
            accept="application/json,.json"
            button-text="选择导出包"
            placeholder="未选择任何文件"
            @change="onFile"
          />
          <AppButton variant="ghost" :loading="busy" @click="preview">预览</AppButton>
        </div>
        <textarea
          v-model="bundleText"
          class="textarea"
          rows="5"
          placeholder="或把导出包的 JSON 粘贴到这里"
          aria-label="导入包 JSON"
        ></textarea>
        <p v-if="parseError" class="field-err">{{ parseError }}</p>

        <div v-if="dryRun" class="plan">
          <p class="plan__summary">{{ dryRun.summary }}</p>
          <p class="plan__line">
            新增账户 {{ dryRun.plan.accountsToAdd.active }} active / {{ dryRun.plan.accountsToAdd.disabled }} disabled ·
            别名 {{ dryRun.plan.aliasesToAdd }} · 绑定 {{ dryRun.plan.bindingsToAdd }} ·
            供应商类型 {{ dryRun.plan.providerTypesToAdd }}
          </p>
          <p class="plan__line">冲突 {{ dryRun.plan.conflicts.length }} · 跳过 {{ dryRun.plan.skipped.length }} ·
            仅掩码 {{ dryRun.containsNoSecrets ? '是' : '否' }}</p>
          <p v-if="dryRun.accountsNeedingKeys.length > 0" class="plan__warn">
            有 {{ dryRun.accountsNeedingKeys.length }} 个账户导入后需要手工补录上游 Key。
          </p>
          <AppButton variant="primary" :loading="busy" @click="apply">确认应用</AppButton>
        </div>

        <div v-if="applyResult" class="plan plan--ok">
          <p class="plan__summary">{{ applyResult.summary }}</p>
          <p class="plan__line">
            已建账户 {{ applyResult.applied.accountsCreated }} · 别名 {{ applyResult.applied.aliasesCreated }} ·
            绑定 {{ applyResult.applied.bindingsCreated }}
          </p>
          <p v-if="applyResult.accountsNeedingKeys.length > 0" class="plan__warn">
            请到「供应商」为 {{ applyResult.accountsNeedingKeys.length }} 个账户补录上游 Key。
          </p>
        </div>
      </div>
    </div>


    <div class="grid-2 grid-2--bottom">
      <div class="card">
        <h2 class="card__title">数据保留与容量</h2>
        <template v-if="retention">
          <p class="card__body">
            保留 <strong>{{ retention.retentionDays }} 天</strong> 或最近
            <strong>{{ retention.maxLogRows.toLocaleString('zh-CN') }} 条</strong>日志，
            以<strong>先触发者</strong>为准。当前阈值由{{ triggerText(retention.triggeredBy) }}决定，
            截止 {{ fmtTime(retention.cutoff) }}。
          </p>
          <div class="cap">
            <div class="cap__head">
              <span>请求日志</span>
              <span :class="['cap__num', retention.overRowLimit ? 'cap__num--over' : '']">
                {{ retention.totalLogs.toLocaleString('zh-CN') }} / {{ retention.maxLogRows.toLocaleString('zh-CN') }}
              </span>
            </div>
            <div class="cap__bar" role="progressbar" :aria-valuenow="capRatio" aria-valuemin="0" aria-valuemax="100">
              <span :class="['cap__fill', retention.overRowLimit ? 'cap__fill--over' : '']" :style="{ width: capRatio + '%' }"></span>
            </div>
            <p v-if="retention.overRowLimit" class="cap__warn" role="alert">
              已超过行数上限，下一轮自动清理会立即压回上限；若持续出现，说明写入速度高于清理速度。
            </p>
            <p class="cap__line">
              分钟聚合 {{ retention.totalStats.toLocaleString('zh-CN') }} 行 ·
              本轮待删日志 {{ retention.expiredLogs.toLocaleString('zh-CN') }} 条 /
              聚合 {{ retention.expiredStats.toLocaleString('zh-CN') }} 行
            </p>
          </div>
        </template>
        <p v-else class="card__body">读取保留状态失败，或服务未配置数据库。</p>
        <p class="card__hint">
          日志与分钟聚合<strong>共用同一截止点</strong>（两表寿命对称）。服务每 1 分钟自动检查一次，
          单轮未清完会立即连续追赶（有轮数与时间上限），分批删除且批间让出事件循环，
          <strong>清理不会把请求堵住</strong>；这里只提供手动立即清理。
        </p>
        <div class="btn-row">
          <AppButton variant="danger" @click="cleanup">立即清理</AppButton>
        </div>
        <p v-if="cleanupResult" class="cleanup">
          已删除日志 {{ cleanupResult.logsDeleted }} 条 / 聚合 {{ cleanupResult.statsDeleted }} 行
          （由{{ triggerText(cleanupResult.triggeredBy) }}触发，耗时 {{ cleanupResult.durationMs }} ms）
          <span v-if="cleanupResult.truncated">。已达单轮上限，剩余会由下一轮继续清理</span>。
        </p>
      </div>

      <div class="card">
        <h2 class="card__title">限流策略</h2>
        <p class="card__body">
          表驱动策略，改配置后需热重建才生效。{{ rateLimit?.active ? '当前实例已接线。' : '当前实例未接线。' }}
        </p>
        <div class="strategies">
          <div v-for="s in rateLimit?.strategies ?? []" :key="s.typeKey" class="strategy">
            <span class="mono">{{ s.typeKey }}</span>
            <span class="muted">{{ s.strategy }} · {{ s.windowHuman }} / {{ s.maxRequests }} 次</span>
          </div>
          <p v-if="(rateLimit?.strategies ?? []).length === 0" class="card__hint">没有已启用的策略。</p>
          <p v-for="s in rateLimit?.skipped ?? []" :key="s.typeKey" class="field-err">
            {{ s.typeKey }} 配置解析失败：{{ s.reason }}
          </p>
        </div>
        <div class="btn-row">
          <AppButton variant="ghost" @click="reloadLimiter">热重建</AppButton>
        </div>
      </div>
    </div>
    <!-- 操作留痕放在最下方（D-67）：它是排查用的短列表，不是本页主内容 -->
    <section class="traces">
      <div class="traces__head">
        <h2 class="section-title">操作留痕</h2>
        <span class="section-hint">
          无操作者维度（v2.1 取消账号体系）；只记动作、目标与结果，不记请求正文。
        </span>
      </div>
      <DataTable
        :columns="traceColumns"
        :rows="traces"
        row-key="tracePk"
        :loading="traceLoading"
        :error="traceError"
        empty-text="还没有操作记录"
        empty-hint="在其它页面做一次写操作，这里就会出现一条留痕。"
        @retry="loadTraces"
      >
        <template #atUtc="{ row }">
          <span class="mono">{{ fmtTime((row as unknown as OperationTrace).atUtc) }}</span>
        </template>
        <template #action="{ row }">
          <span class="mono">{{ (row as unknown as OperationTrace).action }}</span>
        </template>
        <template #target="{ row }">
          <span class="mono muted">{{ (row as unknown as OperationTrace).target }}</span>
        </template>
        <template #result="{ row }">
          <span :class="['tag', (row as unknown as OperationTrace).result === 'ok' ? 'tag--ok' : 'tag--bad']">
            {{ (row as unknown as OperationTrace).result }}
          </span>
        </template>
      </DataTable>

      <!--
        分页条：只在超过一页时出现。
        只有一页时给"第 1 / 1 页"是纯噪音 —— 而噪音会让人以为还有更多。
      -->
      <div v-if="tracePageCount > 1" class="pager">
        <span class="pager__info">
          第 {{ tracePage + 1 }} / {{ tracePageCount }} 页 · 共 {{ traceTotal }} 条
        </span>
        <div class="pager__btns">
          <AppButton variant="ghost" :disabled="tracePage === 0 || traceLoading" @click="gotoPage(0)">
            首页
          </AppButton>
          <AppButton variant="ghost" :disabled="tracePage === 0 || traceLoading" @click="gotoPage(tracePage - 1)">
            上一页
          </AppButton>
          <AppButton
            variant="ghost"
            :disabled="tracePage >= tracePageCount - 1 || traceLoading"
            @click="gotoPage(tracePage + 1)"
          >
            下一页
          </AppButton>
          <AppButton
            variant="ghost"
            :disabled="tracePage >= tracePageCount - 1 || traceLoading"
            @click="gotoPage(tracePageCount - 1)"
          >
            末页
          </AppButton>
        </div>
      </div>
    </section>

  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__title { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.card__body { font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7; margin: var(--s-4) 0 var(--s-5); }
.card__body strong, .card__hint strong { color: var(--fg-2); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }

.grid-2 { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s-5); }
.grid-2--bottom { margin-top: var(--s-7); }

.file-row { display: flex; align-items: center; gap: var(--s-4); margin-bottom: var(--s-4); }
.file-row > :first-child { flex: 1; min-width: 0; }
.field-err { font-size: var(--t-sm); color: var(--bad); margin-top: var(--s-3); }

.plan { margin-top: var(--s-5); padding: var(--s-5); border: 1px solid var(--border-light); border-radius: var(--r-md); background: var(--elevated); }
.plan--ok { border-color: var(--ok); }
.plan__summary { font-size: var(--t-md); color: var(--fg); margin-bottom: var(--s-3); }
.plan__line { font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7; }
.plan__warn { font-size: var(--t-sm); color: var(--warn); margin: var(--s-3) 0 var(--s-5); }

.section-title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); margin: var(--s-8) 0 var(--s-2); }

/* ── 操作留痕（D-67，置于页面最下方）── */
.traces { margin-top: var(--s-9); padding-top: var(--s-6); border-top: 1px solid var(--border); }
.traces__head { margin-bottom: var(--s-4); }
.traces__head .section-title { margin-top: 0; }
.traces__head .section-hint { display: block; margin-top: var(--s-2); }

.pager {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-4);
  margin-top: var(--s-4);
  flex-wrap: wrap;
}
.pager__info { font-size: var(--t-sm); color: var(--fg-4); }
.pager__btns { display: flex; gap: var(--s-2); }
.section-hint { font-size: var(--t-sm); color: var(--fg-4); margin-bottom: var(--s-5); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }
.tag { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); }
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--bad { color: var(--bad); border-color: var(--bad); }

.strategies { display: flex; flex-direction: column; gap: var(--s-3); margin-bottom: var(--s-5); }
.strategy { display: flex; justify-content: space-between; gap: var(--s-4); padding: var(--s-3) var(--s-4); background: var(--elevated); border-radius: var(--r-sm); font-size: var(--t-sm); }
.btn-row { margin-top: var(--s-5); }
.cleanup { font-size: var(--t-sm); color: var(--ok); margin-top: var(--s-4); }

.cap { margin: 0 0 var(--s-5); }
.cap__head { display: flex; justify-content: space-between; font-size: var(--t-sm); color: var(--fg-3); margin-bottom: var(--s-3); }
.cap__num { font-family: var(--font); color: var(--fg-2); }
.cap__num--over { color: var(--bad); }
.cap__bar { height: 6px; border-radius: 3px; background: var(--elevated); border: 1px solid var(--border-light); overflow: hidden; }
.cap__fill { display: block; height: 100%; background: var(--neon); transition: width .2s ease; }
.cap__fill--over { background: var(--bad); }
.cap__warn { font-size: var(--t-sm); color: var(--bad); margin-top: var(--s-3); line-height: 1.7; }
.cap__line { font-size: var(--t-sm); color: var(--fg-4); margin-top: var(--s-3); line-height: 1.7; }
.err { padding: var(--s-5); margin-bottom: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); font-size: var(--t-sm); }
</style>
