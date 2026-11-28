<script setup lang="ts">
/**
 * 熔断状态与手动解冻。
 *
 * ── 这个页面回答什么 ──
 * 上游连续失败会被冻住。全部冻住时客户端直接 503，而日志只写 `all_failed`
 * 不写候选明细。这个页面把"哪些 Key 被冻、还要等多久、连续失败几次"
 * 直接摆出来，并提供人工解冻。
 *
 * ── 解冻不是"修好" ──
 * 重置只清熔断计数，不碰上游。上游没恢复，下一个请求会立刻再冻一轮。
 * 所以解冻按钮要配说明文字，别让人以为点一下就修好了。
 * 这正是顶部那段提示存在的理由 —— 它是操作预期管理，不是装饰。
 */
import { onMounted, ref } from 'vue';
import {
  api, ApiError, type CircuitRow,
} from '../api/client';
import { confirm, toast } from '../state/ui';
import AppButton from '../components/AppButton.vue';

const rows = ref<CircuitRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
/** 当前正在解冻的行标识（keyPk::model），用于按钮 loading 与防重复点击 */
const busyKey = ref<string | null>(null);
const resettingAll = ref(false);

function rowKey(r: CircuitRow): string {
  return `${r.keyPk}::${r.model}`;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const res = await api.circuits();
    rows.value = res.data;
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

/** 单条解冻。直接执行，不弹确认 —— 它只清计数，不改配置、不可逆后果有限 */
async function unfreeze(row: CircuitRow): Promise<void> {
  const k = rowKey(row);
  if (busyKey.value) return;
  busyKey.value = k;
  try {
    const res = await api.resetCircuits({ keyPk: row.keyPk, model: row.model });
    toast(`已解冻，剩余 ${res.remaining} 个候选仍冻结`, 'ok');
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  } finally {
    busyKey.value = null;
  }
}

/** 全部解冻会一次放开所有候选，影响面大 —— 必须确认 */
async function unfreezeAll(): Promise<void> {
  if (resettingAll.value) return;
  const ok = await confirm({
    title: '解冻全部候选？',
    detail: '这会清空所有 Key 的熔断计数，下一次请求会重新尝试它们。'
      + '如果上游仍然故障，会很快再次冻结 —— 解冻不等于修好上游。',
    confirmText: '全部解冻',
  });
  if (!ok) return;
  resettingAll.value = true;
  try {
    const res = await api.resetCircuits();
    toast(`已全部解冻，剩余 ${res.remaining} 个候选仍冻结`, 'ok');
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  } finally {
    resettingAll.value = false;
  }
}

function fmtWait(seconds: number): string {
  if (seconds <= 0) return '立即可重试';
  if (seconds < 60) return `${seconds} 秒`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`;
}

function shortKey(pk: string): string {
  return pk.slice(0, 8);
}

/**
 * 把熔断条目翻译成人能据此行动的原因。
 *
 * 状态码优先于 kind、kind 优先于分类 —— 因为 402 在熔断分类里只是
 * bad_request，但使用者真正需要知道的是"没积分了"；
 * 只显示分类会让人对着"请求错误"四个字猜半天。
 */
function failureReason(r: CircuitRow): string {
  const code = r.lastStatusCode;
  if (code !== null) {
    if (code === 401 || code === 403) return '凭据失效 / 无权限（401/403）';
    if (code === 402) return '余额不足 / 无积分（402）';
    if (code === 429) return '上游限流 / 配额耗尽（429）';
    if (code >= 500) return `上游故障（HTTP ${code}）`;
    if (code === 400 || code === 404 || code === 405 || code === 422) {
      return `请求或模型名被拒（HTTP ${code}）`;
    }
  }
  switch (r.lastErrorKind) {
    case 'timeout': return '上游响应超时';
    case 'network': return '网络连接中断 / 流提前断开';
    case 'empty_stream': return '上游返回空流';
    case 'rate_limited': return '上游限流';
    case 'http_5xx': return '上游 5xx 故障';
    default: break;
  }
  switch (r.lastErrorClass) {
    case 'auth': return '凭据类错误';
    case 'bad_request': return '请求或模型被拒';
    case 'transient': return '上游瞬时故障';
    default: return '原因未记录（旧熔断条目）';
  }
}

function fmtAt(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">熔断管理</h1>
        <p class="page-sub">
          只列处于<strong>冻结</strong>或<strong>半开</strong>的候选，并标明供应商账户、真实模型与冻结原因。
          解冻只清计数、不修上游 —— 上游没恢复时会再次冻结。
        </p>
      </div>
      <div class="head-actions">
        <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
        <AppButton
          variant="primary"
          :loading="resettingAll"
          :disabled="rows.length === 0"
          @click="unfreezeAll"
        >全部解冻</AppButton>
      </div>
    </header>

    <div v-if="error" class="err" role="alert">
      <p>加载失败：{{ error }}</p>
      <AppButton variant="ghost" @click="load">重试</AppButton>
    </div>

    <div v-else-if="loading && rows.length === 0" class="hint">正在加载…</div>

    <div v-else-if="rows.length === 0" class="card empty">
      <p class="empty__title">当前没有冻结的候选</p>
      <p class="card__hint">
        这不代表一切正常：本页只看熔断状态。上游 5xx、限流、超时但还没触发冻结的失败，
        要到「请求日志」或「告警」里看。
      </p>
    </div>

    <template v-else>
      <div class="summary">
        <span class="summary__item">
          <span class="summary__num">{{ rows.length }}</span> 个候选暂不可用
        </span>
        <span class="summary__item">
          <span class="summary__num">{{ rows.filter((r) => r.status === 'open').length }}</span> 个完全冻结
        </span>
        <span class="summary__item">
          <span class="summary__num">{{ rows.filter((r) => r.status === 'half_open').length }}</span> 个半开探测
        </span>
      </div>

      <div class="rows">
        <article v-for="r in rows" :key="rowKey(r)" class="card row">
          <div class="row__main">
            <div class="row__head">
              <span :class="['badge', `badge--${r.status}`]">
                {{ r.status === 'open' ? '冻结' : r.status === 'half_open' ? '半开' : r.status }}
              </span>
              <span class="row__supplier">{{ r.accountName ?? '未知账户' }}</span>
              <span v-if="r.providerType" class="mono row__provider">{{ r.providerType }}</span>
              <span class="mono row__key" :title="r.keyPk">{{ shortKey(r.keyPk) }}</span>
            </div>
            <div class="mono row__model">{{ r.model || '（未记录模型）' }}</div>
            <div class="row__meta">
              <span>冻结原因 <strong class="reason">{{ failureReason(r) }}</strong></span>
              <span class="sep">·</span>
              <span>连续失败 <strong>{{ r.consecutiveFailures }}</strong> 次</span>
              <span class="sep">·</span>
              <span>{{ fmtWait(r.retryAfterSeconds) }}</span>
              <span class="sep">·</span>
              <span>冻结于 {{ fmtAt(r.frozenAt) }}</span>
              <template v-if="r.circuitPolicy">
                <span class="sep">·</span>
                <span>策略：首次 {{ r.circuitPolicy.transientFreezeSeconds }}s / 阈值 {{ r.circuitPolicy.failureThreshold }}</span>
              </template>
            </div>
          </div>
          <AppButton
            variant="ghost"
            :loading="busyKey === rowKey(r)"
            :disabled="busyKey !== null"
            @click="unfreeze(r)"
          >解冻</AppButton>
        </article>
      </div>

      <p class="foot-hint">
        解冻按 <span class="mono">keyPk :: model</span> 精确定位。若同一 Key 下多个模型被冻，
        需要分别解冻，或用上方「全部解冻」。
      </p>
    </template>
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 680px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }
.head-actions { display: flex; gap: var(--s-3); align-items: center; flex-shrink: 0; }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.hint { font-size: var(--t-sm); color: var(--fg-4); }
.empty { text-align: center; padding: var(--s-9); }
.empty__title { font-size: var(--t-md); color: var(--fg-2); margin-bottom: var(--s-3); }

.err { display: flex; align-items: center; justify-content: space-between; gap: var(--s-5); padding: var(--s-5); border: 1px solid var(--bad); border-radius: var(--r-lg); color: var(--bad); }

.summary { display: flex; gap: var(--s-6); margin-bottom: var(--s-5); font-size: var(--t-sm); color: var(--fg-3); }
.summary__num { font-size: var(--t-lg); font-weight: 600; color: var(--fg); margin-right: var(--s-2); }

.rows { display: flex; flex-direction: column; gap: var(--s-4); }
.row { display: flex; align-items: center; justify-content: space-between; gap: var(--s-5); }
.row__main { min-width: 0; }
.row__head { display: flex; align-items: center; gap: var(--s-4); flex-wrap: wrap; }
.row__supplier { font-size: var(--t-sm); color: var(--fg); font-weight: 600; }
.row__provider { font-size: var(--t-2xs); color: var(--fg-4); }
.row__key { font-size: var(--t-sm); color: var(--fg-3); }
.row__model { font-size: var(--t-sm); color: var(--fg); margin-top: var(--s-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row__meta { display: flex; gap: var(--s-3); margin-top: var(--s-3); font-size: var(--t-sm); color: var(--fg-3); flex-wrap: wrap; }
.row__meta strong { color: var(--warn); font-weight: 600; }
.reason { color: var(--bad) !important; }
.sep { color: var(--fg-4); }

.badge { font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm); border: 1px solid var(--border-light); white-space: nowrap; }
.badge--open { color: var(--bad); border-color: var(--bad); }
.badge--half_open { color: var(--warn); border-color: var(--warn); }
.mono { font-family: var(--font); }

.foot-hint { margin-top: var(--s-5); font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
</style>
