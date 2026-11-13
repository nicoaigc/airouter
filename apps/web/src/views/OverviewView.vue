<script setup lang="ts">
/**
 * 总览（对应原型 P2 的核心部分）。
 *
 * 数据只有一个来源：`GET /stats`。不做前端聚合 ——
 * 前端聚合会在数据量上来后变成卡顿，而且会与后端口径分叉。
 *
 * 三个刻意的展示决定：
 *  1. `successRate` 为 null 时显示「—」而不是 0% —— 0% 看起来像"全挂了"
 *  2. `avgLatencyMs` 为 null 时同样显示「—」而不是 0 ms —— 0 看起来像"极快"
 *  3. usage_mode 分项只在有数据时显示 —— 全零的分项是噪音
 */
import { onMounted, ref, computed } from 'vue';
import { api, ApiError, type StatsResponse, type RequestLogRow } from '../api/client';
import AppButton from '../components/AppButton.vue';

const stats = ref<StatsResponse | null>(null);
const recent = ref<RequestLogRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

/** 时间窗：默认 24 小时，可切 1h / 24h / 7d */
const windowKey = ref<'1h' | '24h' | '7d'>('24h');

const WINDOWS: Record<'1h' | '24h' | '7d', { label: string; ms: number }> = {
  '1h': { label: '1 小时', ms: 3600_000 },
  '24h': { label: '24 小时', ms: 24 * 3600_000 },
  '7d': { label: '7 天', ms: 7 * 24 * 3600_000 },
};

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const now = Date.now();
    const from = new Date(now - WINDOWS[windowKey.value].ms).toISOString();
    const to = new Date(now).toISOString();
    const [s, logs] = await Promise.all([
      api.stats({ from, to }),
      /* 分页信封（D-56）：总览只要最近 8 条，取 .data */
      api.listLogs({ limit: 8 }),
    ]);
    stats.value = s;
    recent.value = logs.data;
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

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}

const kpi = computed(() => {
  const s = stats.value;
  if (!s) return [];
  return [
    {
      label: '请求数',
      value: fmtNum(s.requests),
      hint: s.failed > 0 ? `${s.success} 成功 / ${s.failed} 失败` : `${s.success} 次成功`,
    },
    {
      label: '成功率',
      // null → "—"：0% 会被误读成"全部失败"
      value: s.successRate === null ? '—' : `${(s.successRate * 100).toFixed(1)}%`,
      /**
       * 失败数用后端的 `failed` 字段，不用 `requests - success`。
       *
       * 后者在有 unknownSuccess（迁移前无 is_success 的历史行）时会多算 ——
       * 那些行的成败是未知的，把它们算成失败会让运营去找并不存在的故障。
       */
      hint: s.requests === 0
        ? '窗口内无请求'
        : s.unknownSuccess > 0
          ? `${s.failed} 次失败 · ${s.unknownSuccess} 条口径未知`
          : `${s.failed} 次失败`,
      tone: s.successRate === null ? 'muted' : s.successRate >= 0.95 ? 'ok' : s.successRate >= 0.8 ? 'warn' : 'bad',
    },
    {
      label: 'TOKEN 总量',
      value: fmtNum(s.inputTokens + s.outputTokens),
      hint: `入 ${fmtNum(s.inputTokens)} / 出 ${fmtNum(s.outputTokens)}`,
    },
    {
      label: '平均延迟',
      // null → "—"：0 ms 会被误读成"极快"
      value: s.avgLatencyMs === null ? '—' : `${Math.round(s.avgLatencyMs)} ms`,
      hint: s.avgLatencyMs === null ? '无延迟样本' : '网关内耗时',
      tone: 'muted',
    },
  ];
});

const hasModeSplit = computed(() => (stats.value?.byUsageMode.length ?? 0) > 0);
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">总览</h1>
        <p class="page-sub">用量取自分钟聚合，成功率取自请求明细 —— 两者口径不同，故分别标注。</p>
      </div>
      <div class="win">
        <button
          v-for="(w, k) in WINDOWS"
          :key="k"
          :class="['win__btn', { 'is-active': windowKey === k }]"
          @click="setWindow(k)"
        >
          {{ w.label }}
        </button>
        <AppButton variant="ghost" :loading="loading" @click="load">刷新</AppButton>
      </div>
    </header>

    <p v-if="error" class="form-error" role="alert">{{ error }}</p>

    <div v-if="stats" class="kpi-grid">
      <article v-for="item in kpi" :key="item.label" class="kpi">
        <p class="kpi__label">{{ item.label }}</p>
        <p :class="['kpi__value', item.tone ? `kpi__value--${item.tone}` : '']">{{ item.value }}</p>
        <p class="kpi__hint">{{ item.hint }}</p>
      </article>
    </div>

    <!-- usage_mode 分项：只在有数据时显示，全零分项是噪音 -->
    <div v-if="hasModeSplit" class="mode-split">
      <p class="mode-split__label">按计量模式</p>
      <div class="mode-split__items">
        <div v-for="m in stats!.byUsageMode" :key="m.mode" class="mode-item">
          <span class="mode-item__name">{{ m.mode }}</span>
          <span class="mode-item__val mono">{{ m.requests }} 次</span>
          <!--
            ── unknown 不显示 "0 tok"（D-54）──
            "0 tok" 读起来是"测出来是零消耗"，而 unknown 的真实含义是
            **没有拿到这份数据**。两者混用会让人以为计量坏了或者流量不花钱，
            于是往错误方向查（查配额、查计费）。
            用 "—" 明确表达"无此数据"。
          -->
          <span class="mode-item__val mono muted">
            {{ m.mode === 'unknown' ? '—' : `${fmtNum(m.inputTokens + m.outputTokens)} tok` }}
          </span>
        </div>
      </div>
      <p class="mode-split__hint">
        native 是上游返回的精确 usage；estimated 是按字符推算；unknown
        表示**没有**这份数据（上游未上报或请求未成功），因此不显示 token 数。
        三类不混合累加，避免把"不知道"算成 0 拉低缓存命中率之类的比值。
      </p>
    </div>

    <!-- 最近请求 -->
    <div class="recent">
      <div class="recent__head">
        <h2 class="recent__title">最近请求</h2>
      </div>
      <p v-if="recent.length === 0" class="hint">
        还没有请求。配好供应商与别名后，用客户端 Key 发一次请求即可看到。
      </p>
      <ul v-else class="recent__list">
        <li v-for="r in recent" :key="r.traceId" class="recent__item">
          <span :class="['recent__code', r.statusCode && r.statusCode < 300 ? 'ok' : r.statusCode && r.statusCode < 500 ? 'warn' : 'bad']">
            {{ r.statusCode ?? '—' }}
          </span>
          <span class="recent__time mono">{{ fmtTime(r.startedAt) }}</span>
          <!--
            同样的问题：unknown 行显示 "0 / 0 tok" 会被读成"这次没消耗"。
            `usageMode` 是随行存的，直接用它判断即可，不需要另查。
          -->
          <span class="recent__tok mono muted">
            {{ r.usageMode === 'unknown' ? '— / — tok' : `${r.inputTokens} / ${r.outputTokens} tok` }}
          </span>
          <!--
            降级与错误来源放在固定宽度的槽里，而不是 v-if 后自然流动。
            否则只有少数行有这两个值，flex 会把它们推到最右，
            与其它行的列完全对不齐 —— 看起来像布局坏了。
          -->
          <span class="recent__fb">{{ r.fallbackCount > 0 ? `降级 ${r.fallbackCount} 次` : '' }}</span>
          <span class="recent__err mono">{{ r.errorSource ?? '' }}</span>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.page-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-6);
  margin-bottom: var(--s-8);
}
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); }

.win { display: flex; align-items: center; gap: var(--s-2); }

.win__btn {
  height: 28px;
  padding: 0 var(--s-4);
  border-radius: var(--r-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--fg-3);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
}
.win__btn:hover { color: var(--fg); background: var(--elevated); }
.win__btn.is-active {
  color: var(--neon);
  border-color: color-mix(in srgb, var(--neon) 40%, transparent);
  background: color-mix(in srgb, var(--neon) 10%, transparent);
}
.win__btn:focus-visible { outline: 2px solid var(--neon); outline-offset: 2px; }

.kpi-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--s-5);
  margin-bottom: var(--s-8);
}

.kpi {
  padding: var(--s-6);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
}
.kpi__label {
  font-size: var(--t-2xs);
  letter-spacing: 0.08em;
  color: var(--fg-4);
  text-transform: uppercase;
  margin-bottom: var(--s-4);
}
.kpi__value {
  font-size: var(--t-3xl);
  font-weight: 600;
  color: var(--fg);
  line-height: 1.1;
  margin-bottom: var(--s-3);
}
.kpi__value--ok { color: var(--ok); }
.kpi__value--warn { color: var(--warn); }
.kpi__value--bad { color: var(--bad); }
.kpi__value--muted { color: var(--fg-2); }
.kpi__hint { font-size: var(--t-xs); color: var(--fg-4); }

.mode-split {
  padding: var(--s-6);
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  margin-bottom: var(--s-8);
}
.mode-split__label {
  font-size: var(--t-2xs);
  letter-spacing: 0.08em;
  color: var(--fg-4);
  text-transform: uppercase;
  margin-bottom: var(--s-4);
}
.mode-split__items { display: flex; flex-wrap: wrap; gap: var(--s-5); }
.mode-item { display: flex; align-items: baseline; gap: var(--s-3); }
.mode-item__name { font-size: var(--t-sm); color: var(--fg-2); }
.mode-item__val { font-size: var(--t-sm); color: var(--fg); }
.mode-split__hint { font-size: var(--t-xs); color: var(--fg-4); margin-top: var(--s-4); line-height: 1.6; }

.recent {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  padding: var(--s-6);
}
.recent__head { margin-bottom: var(--s-5); }
.recent__title { font-size: var(--t-md); font-weight: 600; }

.recent__list { list-style: none; display: flex; flex-direction: column; gap: var(--s-2); }

.recent__item {
  display: grid;
  grid-template-columns: 44px 86px 1fr 84px 110px;
  align-items: center;
  gap: var(--s-4);
  padding: var(--s-3) var(--s-4);
  border-radius: var(--r-sm);
  font-size: var(--t-sm);
}
.recent__item:hover { background: var(--elevated); }

.recent__code { font-family: var(--font); font-weight: 600; }
.recent__code.ok { color: var(--ok); }
.recent__code.warn { color: var(--warn); }
.recent__code.bad { color: var(--bad); }
.recent__time { color: var(--fg-3); }
.recent__fb { color: var(--warn); font-size: var(--t-xs); }
.recent__err { font-size: var(--t-xs); color: var(--bad); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.mono { font-family: var(--font); }
.muted { color: var(--fg-4); }
.hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

.form-error {
  font-size: var(--t-sm);
  color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-bottom: var(--s-6);
}
</style>
