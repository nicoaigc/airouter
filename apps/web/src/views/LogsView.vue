<script setup lang="ts">
/**
 * 请求日志（对应原型 P6）。
 *
 * 关键取舍：**列表里不显示任何请求内容**。这不是 UI 省事，
 * 而是因为库里根本没有正文字段（D-14 正文零存储）。
 * 界面能显示的只有画像（消息条数、体积、有没有图片）。
 *
 * 这一点必须在使用者面前说清楚，否则他会以为"日志功能不完整"。
 * 页面顶部那句提示就是干这个用的。
 */
import { onMounted, onBeforeUnmount, ref, computed, watch } from 'vue';
import { api, ApiError, type RequestLogRow, type AccountRow } from '../api/client';
import AppButton from '../components/AppButton.vue';
import AppSelect from '../components/AppSelect.vue';
import DataTable, { type Column } from '../components/DataTable.vue';

const rows = ref<RequestLogRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const filterStatus = ref('');
const filterError = ref('');
/** 供应商筛选用账户 UUID：日志里的显示名是写入快照，账户改名后按名字筛会漏历史 */
const filterAccount = ref('');
/** 模型关键字：匹配别名或真实模型，交给后端做大小写不敏感的模糊查询 */
const filterModel = ref('');
const suppliers = ref<AccountRow[]>([]);

/**
 * 供应商下拉。用名字展示、UUID 提交 —— 使用者认得名字，
 * 而日志里的 account_name 是历史快照，拿它当筛选键会在账户改名后失效。
 */
const accountOptions = computed(() => [
  { value: '', label: '全部供应商' },
  ...suppliers.value.map((s) => ({ value: s.accountPk, label: s.name })),
]);

/**
 * 筛选项提成常量而不是散在模板里的 `<option>`：
 * 非原生下拉需要 `{ value, label }` 结构，而模板里的 option 是
 * 子节点形式 —— 两者无法共用。放这里还有一个好处：
 * 将来加状态码只需改一处，不会漏掉某个视图。
 */
const STATUS_OPTIONS = [
  { value: '', label: '全部' },
  ...[200, 400, 401, 404, 429, 499, 502, 503].map((n) => ({ value: String(n), label: String(n) })),
];

const ERROR_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'all_failed', label: 'all_failed' },
  { value: 'model_not_found', label: 'model_not_found' },
  { value: 'no_candidate', label: 'no_candidate' },
  { value: 'bad_request', label: 'bad_request' },
  { value: 'client_aborted', label: 'client_aborted' },
  { value: 'upstream_error', label: 'upstream_error' },
];
const detail = ref<RequestLogRow | null>(null);

/**
 * ── 分页状态（D-56）──
 *
 * 之前是固定 `limit: 200` 一次性拉回来，200 条以后的日志在界面上
 * **根本到不了**：既不能翻页，也看不出"还有更多"。日志是只增不减的，
 * 用几天就会越过这个数，于是"请求日志"变成一个只能看最近 200 条的列表，
 * 而界面上没有任何地方说明这一点。
 */
const PAGE_SIZE = 50;
const page = ref(1);
const total = ref(0);

/** 总页数；至少 1，避免"0 条"时显示 0/0 页这种别扭数字 */
const pageCount = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));

const columns: Column[] = [
  { key: 'startedAt', label: '时间', width: '1.4fr' },
  { key: 'statusCode', label: '状态', width: '80px' },
  /**
   * ── 这两列是排查时最先要看的（D-54）──
   *
   * 原先这里叫「请求画像」并只显示消息条数，注释还坦白写着
   * "日志表没有 model 列，所以不能叫模型"。那是个被接受下来的缺陷：
   * 出了问题想知道"打到哪个供应商、哪个模型"，得先去猜 keyPk 的 UUID。
   *
   * 现在两列分开：
   *   · 供应商 = 账户名（人认得的那个名字，写入时快照）
   *   · 模型 = 别名 + 真实模型（不一致时把真实模型标出来，那就是降级）
   */
  { key: 'route', label: '供应商 / 模型', width: '2fr' },
  { key: 'shapeHint', label: '请求画像', width: '1fr' },
  { key: 'tokens', label: 'TOKEN (入/出)', width: '1.2fr', align: 'right' },
  { key: 'fallbackCount', label: '降级', width: '70px', align: 'right' },
  { key: 'latency', label: '耗时', width: '90px', align: 'right' },
];

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const res = await api.listLogs({
      ...(filterStatus.value ? { status: filterStatus.value } : {}),
      ...(filterError.value ? { errorSource: filterError.value } : {}),
      ...(filterAccount.value ? { accountPk: filterAccount.value } : {}),
      ...(filterModel.value.trim() ? { model: filterModel.value.trim() } : {}),
      limit: PAGE_SIZE,
      offset: (page.value - 1) * PAGE_SIZE,
    });
    rows.value = res.data;
    total.value = res.total;
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

/**
 * 筛选变化时必须**回到第 1 页**并重新取数。
 *
 * 不重置页码会得到一个空列表：比如先翻到第 5 页，再筛一个只有 3 条结果的
 * 状态码 —— offset 仍是 200，服务器诚实地返回空数组，界面看起来像"没有记录"。
 */
let lastModelQuery = '';
function reload(): void {
  page.value = 1;
  lastModelQuery = filterModel.value.trim();
  void load();
}

/**
 * 模型关键字防抖。每敲一个字符就打一次 /logs，输入 12 个字符就是 12 次全表
 * 计数查询 —— 这个端点带 count(*)，比普通列表重。300ms 足够跟上打字节奏，
 * 又不会把数据库当输入法用。
 */
let modelTimer: ReturnType<typeof setTimeout> | undefined;
watch(filterModel, () => {
  page.value = 1;
  const q = filterModel.value.trim();
  // 清除筛选时 clearFilters 已经带着空关键字请求过，别再重复打一次
  if (q === lastModelQuery) return;
  if (modelTimer) clearTimeout(modelTimer);
  modelTimer = setTimeout(() => reload(), 300);
});
onBeforeUnmount(() => {
  if (modelTimer) clearTimeout(modelTimer);
});

/** 供应商列表只用于筛选下拉；取不到时日志照常显示，下拉退化成只有"全部" */
async function loadSuppliers(): Promise<void> {
  try {
    suppliers.value = await api.listSuppliers();
  } catch {
    suppliers.value = [];
  }
}

function goPage(next: number): void {
  const clamped = Math.min(Math.max(1, next), pageCount.value);
  if (clamped === page.value) return;
  page.value = clamped;
  void load();
}

onMounted(() => {
  void load();
  void loadSuppliers();
});

function fmtTime(iso: string): string {
  // 库里全是 UTC（NFR-07），展示层按时区渲染 —— 这里是唯一做转换的地方
  const d = new Date(iso);
  return d.toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
}

function latencyOf(r: RequestLogRow): string {
  if (!r.endedAt) return '—';
  const ms = new Date(r.endedAt).getTime() - new Date(r.startedAt).getTime();
  return ms >= 0 ? `${ms} ms` : '—';
}

/** 画像里的体积信息用于判断"这条请求有多大"，而不是"它说了什么" */
function shapeOf(r: RequestLogRow): Record<string, unknown> {
  return (r.requestShape ?? {}) as Record<string, unknown>;
}

const hasFilters = computed(() => Boolean(
  filterStatus.value || filterError.value || filterAccount.value || filterModel.value.trim(),
));

/** 状态码配色：区分"正常 / 客户端错 / 服务端错"，比统一灰色有用得多 */
function statusClass(code: number | null): string {
  if (code === null) return 'code--muted';
  if (code >= 200 && code < 300) return 'code--ok';
  if (code >= 400 && code < 500) return 'code--warn';
  return 'code--bad';
}

function clearFilters(): void {
  filterStatus.value = '';
  filterError.value = '';
  filterAccount.value = '';
  filterModel.value = '';
  if (modelTimer) clearTimeout(modelTimer);
  reload();
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">请求日志</h1>
        <p class="page-sub">
          每条记录对应一次客户端请求。<strong>不含请求与响应正文</strong> ——
          正文从不落库（D-14），只保留请求画像用于排查。
        </p>
      </div>
      <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
    </header>

    <div class="filters">
      <label class="filter">
        <span class="filter__label">供应商</span>
        <AppSelect
          v-model="filterAccount"
          size="sm"
          aria-label="按供应商筛选"
          :options="accountOptions"
          @update:model-value="reload"
        />
      </label>

      <label class="filter">
        <span class="filter__label">模型</span>
        <input
          v-model="filterModel"
          class="input input--sm filter__search"
          type="search"
          placeholder="模型 ID（模糊）…"
          aria-label="按模型 ID 模糊筛选"
          @keyup.enter="reload"
        />
      </label>

      <label class="filter">
        <span class="filter__label">状态码</span>
        <AppSelect
          v-model="filterStatus"
          size="sm"
          aria-label="按状态码筛选"
          :options="STATUS_OPTIONS"
          @update:model-value="reload"
        />
      </label>

      <label class="filter">
        <span class="filter__label">错误来源</span>
        <AppSelect
          v-model="filterError"
          size="sm"
          aria-label="按错误来源筛选"
          :options="ERROR_OPTIONS"
          @update:model-value="reload"
        />
      </label>

      <AppButton v-if="hasFilters" variant="subtle" @click="clearFilters">清除筛选</AppButton>
      <!--
        计数要显示**筛选后的总数**而不是本页条数（D-56）。
        "50 条"读起来像全部，而实际可能是 3000 条里的第 1 页 ——
        这正是之前"日志好像只有几百条"的错觉来源。
      -->
      <span class="filters__count">
        <template v-if="total > 0">共 {{ total }} 条</template>
        <template v-else>0 条</template>
      </span>
    </div>

    <DataTable
      :columns="columns"
      :rows="rows"
      row-key="traceId"
      :loading="loading"
      :error="error"
      :empty-text="hasFilters ? '没有匹配的请求' : '还没有请求'"
      :empty-hint="hasFilters
        ? '试试放宽筛选条件，或点「清除筛选」。'
        : '用客户端的 Key 发一次请求，这里就会出现记录。'"
      @retry="load"
    >
      <template #startedAt="{ row }">
        <span class="mono">{{ fmtTime((row as unknown as RequestLogRow).startedAt) }}</span>
      </template>

      <template #statusCode="{ row }">
        <span :class="['code', statusClass((row as unknown as RequestLogRow).statusCode)]">
          {{ (row as unknown as RequestLogRow).statusCode ?? '—' }}
        </span>
      </template>

      <template #route="{ row }">
        <div class="route-cell">
          <span class="route-cell__acct">{{ (row as unknown as RequestLogRow).accountName || '—' }}</span>
          <span class="route-cell__model mono">
            {{ (row as unknown as RequestLogRow).model || (row as unknown as RequestLogRow).realModel || '—' }}
            <!--
              别名与真实模型不一致 = 这次请求被映射/降级了。
              把真实模型标出来，才回答得了"我请求的是 A，实际用了 B 的哪个"。
            -->
            <span
              v-if="(row as unknown as RequestLogRow).realModel
                && (row as unknown as RequestLogRow).realModel !== (row as unknown as RequestLogRow).model"
              class="route-cell__real"
            >→ {{ (row as unknown as RequestLogRow).realModel }}</span>
          </span>
        </div>
      </template>

      <template #shapeHint="{ row }">
        <span class="mono muted">
          {{ (shapeOf(row as unknown as RequestLogRow).msgCount ?? '—') }} 条消息
          <template v-if="shapeOf(row as unknown as RequestLogRow).hasImage"> · 含图</template>
          <template v-if="Number(shapeOf(row as unknown as RequestLogRow).toolCount ?? 0) > 0">
            · {{ shapeOf(row as unknown as RequestLogRow).toolCount }} 工具
          </template>
        </span>
      </template>

      <template #tokens="{ row }">
        <span class="mono">
          {{ (row as unknown as RequestLogRow).inputTokens }} / {{ (row as unknown as RequestLogRow).outputTokens }}
        </span>
      </template>

      <template #fallbackCount="{ row }">
        <span v-if="(row as unknown as RequestLogRow).fallbackCount > 0" class="warn-count">
          {{ (row as unknown as RequestLogRow).fallbackCount }}
        </span>
        <span v-else class="muted">—</span>
      </template>

      <template #latency="{ row }">
        <span class="mono muted">{{ latencyOf(row as unknown as RequestLogRow) }}</span>
      </template>
    </DataTable>

    <!--
      分页条（D-56）。只在真的需要时出现：一页能装完却显示"1 / 1"是噪音。
      首末页按钮与页码输入都给，因为"翻到很深的页"是排查时的真实需求
      （半个月前那次故障），只能点"下一页"要按几百次。
    -->
    <nav v-if="total > PAGE_SIZE" class="pager" aria-label="日志分页">
      <AppButton variant="subtle" :disabled="page <= 1 || loading" @click="goPage(1)">首页</AppButton>
      <AppButton variant="subtle" :disabled="page <= 1 || loading" @click="goPage(page - 1)">上一页</AppButton>

      <label class="pager__jump">
        <span class="pager__label">第</span>
        <!--
          用 number input 而不是只给按钮：深页时逐页点不现实。
          `:value` + @change 手写，而不是 v-model —— v-model 会在每次按键
          触发请求，输入 "12" 时会先打一次 "1"。
        -->
        <input
          class="input input--sm pager__input"
          type="number"
          min="1"
          :max="pageCount"
          :value="page"
          :disabled="loading"
          @change="goPage(Number(($event.target as HTMLInputElement).value))"
        />
        <span class="pager__label">/ {{ pageCount }} 页</span>
      </label>

      <AppButton variant="subtle" :disabled="page >= pageCount || loading" @click="goPage(page + 1)">下一页</AppButton>
      <AppButton variant="subtle" :disabled="page >= pageCount || loading" @click="goPage(pageCount)">末页</AppButton>

      <span class="pager__hint muted">
        第 {{ (page - 1) * PAGE_SIZE + 1 }}–{{ Math.min(page * PAGE_SIZE, total) }} 条
      </span>
    </nav>

    <!-- 详情抽屉 -->
    <div v-if="detail" class="overlay" @click.self="detail = null">
      <aside class="drawer" role="dialog" aria-modal="true" aria-label="请求详情">
        <header class="drawer__head">
          <div>
            <h2 class="drawer__title">请求详情</h2>
            <p class="drawer__sub mono">{{ detail.traceId }}</p>
          </div>
          <AppButton variant="ghost" @click="detail = null">关闭</AppButton>
        </header>

        <div class="drawer__body">
          <dl class="kv">
            <dt>时间</dt><dd class="mono">{{ fmtTime(detail.startedAt) }}</dd>
            <dt>状态码</dt><dd class="mono">{{ detail.statusCode ?? '—' }}</dd>
            <dt>耗时</dt><dd class="mono">{{ latencyOf(detail) }}</dd>
            <dt>供应商账户</dt><dd class="mono">{{ detail.accountName ?? '—' }}</dd>
            <dt>请求模型</dt><dd class="mono">{{ detail.model ?? '—' }}</dd>
            <!--
              真实模型单独一行而不是并进"请求模型"：降级时两者不同，
              而"我请求 A 却用了 B"正是排查时最需要一眼看到的差异。
            -->
            <dt>真实模型</dt>
            <dd class="mono">
              {{ detail.realModel ?? '—' }}
              <span
                v-if="detail.realModel && detail.model && detail.realModel !== detail.model"
                class="route-cell__real"
              >（与请求模型不同）</span>
            </dd>
            <dt>降级次数</dt><dd class="mono">{{ detail.fallbackCount }}</dd>
            <dt>错误来源</dt><dd class="mono">{{ detail.errorSource ?? '—' }}</dd>
            <dt>计量模式</dt><dd class="mono">{{ detail.usageMode }}</dd>
            <dt>输入 token</dt><dd class="mono">{{ detail.inputTokens }}</dd>
            <dt>输出 token</dt><dd class="mono">{{ detail.outputTokens }}</dd>
            <dt>缓存命中</dt><dd class="mono">{{ detail.cachedTokens }}</dd>
          </dl>

          <template v-if="detail.failureCandidates?.length">
            <h3 class="drawer__section">候选失败摘要</h3>
            <p class="hint">全部候选都没能交付首块内容。这里是每个候选的失败原因，已脱敏。</p>
            <dl class="kv">
              <template v-for="(c, i) in detail.failureCandidates" :key="i">
                <dt>#{{ i + 1 }}</dt>
                <dd class="mono">
                  {{ c.account ?? '—' }} / {{ c.model ?? '—' }} / {{ c.kind }}<template v-if="c.status"> / {{ c.status }}</template>
                  <br><span class="muted">{{ c.reason }}</span>
                </dd>
              </template>
            </dl>
          </template>

          <h3 class="drawer__section">请求画像</h3>
          <p class="hint">
            只记结构与体积，不记内容。想复现问题需要在客户端重发一次。
          </p>
          <dl class="kv">
            <dt>消息条数</dt><dd class="mono">{{ shapeOf(detail).msgCount ?? '—' }}</dd>
            <dt>角色序列</dt><dd class="mono">{{ shapeOf(detail).roles ?? '—' }}</dd>
            <dt>请求体积</dt>
            <dd class="mono">
              {{ shapeOf(detail).bodyBytes ? `${shapeOf(detail).bodyBytes} B` : '—' }}
            </dd>
            <dt>含图片</dt><dd class="mono">{{ shapeOf(detail).hasImage ? '是' : '否' }}</dd>
            <dt>工具数量</dt><dd class="mono">{{ shapeOf(detail).toolCount ?? '—' }}</dd>
          </dl>
        </div>
      </aside>
    </div>
  </section>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-6);
  margin-bottom: var(--s-6);
}
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 640px; line-height: 1.6; }
.page-sub strong { color: var(--fg-2); font-weight: 600; }

.filters {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--s-4);
  margin-bottom: var(--s-5);
}
.filter { display: flex; flex-direction: column; gap: var(--s-2); }
.filter__label { font-size: var(--t-2xs); color: var(--fg-4); letter-spacing: 0.06em; }
/* 模型名长短不一，固定宽度给常用的前缀留够空间，又不至于挤掉状态码 */
.filter__search { width: 180px; }
.filters :deep(.sel) { width: 150px; }


.filters__count { margin-left: auto; font-size: var(--t-sm); color: var(--fg-4); }

/*
 * 分页条（D-56）。
 * 用 flex-wrap 而不是固定一行：窄屏下 6 个控件挤在一起会被压缩到不可点，
 * 换行至少每个都还能按。
 */
.pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--s-2);
  margin-top: var(--s-4);
  padding-top: var(--s-4);
  border-top: 1px solid var(--border-light);
}
.pager__jump { display: flex; align-items: center; gap: var(--s-2); }
.pager__label { font-size: var(--t-sm); color: var(--fg-3); }
/* 够放 4 位页码；再宽会把这个控件变成视觉主体 */
.pager__input { width: 64px; text-align: center; }
.pager__hint { margin-left: auto; font-size: var(--t-xs); }

.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }

/*
 * 「供应商 / 模型」单元格（D-54）。
 * 上下两行：账户名给"打到哪"，模型给"用了什么"。窄屏下允许换行，
 * 不省略号截断 —— 模型名的前缀往往相同，截掉尾部就分不清是哪一个。
 */
.route-cell { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.route-cell__acct { font-size: var(--t-sm); color: var(--fg); }
.route-cell__model {
  font-size: var(--t-xs);
  color: var(--fg-4);
  word-break: break-all;
}
/* 别名 ≠ 真实模型：这就是降级/映射，用醒目色标出来 */
.route-cell__real { color: var(--warn); margin-left: var(--s-2); }

.code { font-family: var(--font); font-size: var(--t-sm); font-weight: 600; }
.code--ok { color: var(--ok); }
.code--warn { color: var(--warn); }
.code--bad { color: var(--bad); }
.code--muted { color: var(--fg-4); }

.warn-count { color: var(--warn); font-family: var(--font); font-size: var(--t-sm); }

.overlay {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 0.6);
  z-index: 150;
}
.drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(560px, 100%);
  background: var(--card);
  border-left: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
}
.drawer__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  padding: var(--s-6);
  border-bottom: 1px solid var(--border);
}
.drawer__title { font-size: var(--t-lg); font-weight: 600; }
.drawer__sub { font-size: var(--t-xs); color: var(--fg-4); margin-top: var(--s-2); word-break: break-all; }
.drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); }
.drawer__section {
  font-size: var(--t-md);
  font-weight: 600;
  color: var(--fg);
  margin: var(--s-8) 0 var(--s-3);
}

.kv {
  display: grid;
  grid-template-columns: 110px 1fr;
  gap: var(--s-3) var(--s-5);
  font-size: var(--t-sm);
}
.kv dt { color: var(--fg-4); }
.kv dd { color: var(--fg); margin: 0; word-break: break-all; }

.hint { font-size: var(--t-xs); color: var(--fg-4); line-height: 1.6; margin-bottom: var(--s-4); }
</style>
