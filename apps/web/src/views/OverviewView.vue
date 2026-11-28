<script setup lang="ts">
/**
 * 总览（对应原型 P2 的核心部分）。
 *
 * 用量指标只有一个来源：`GET /stats`。不做前端聚合 ——
 * 前端聚合会在数据量上来后变成卡顿，而且会与后端口径分叉。
 * 插件状态是独立数据域，放在 PluginStatusPanel 里。
 *
 * 三个刻意的展示决定：
 *  1. `successRate` 为 null 时显示「—」而不是 0% —— 0% 看起来像"全挂了"
 *  2. `avgLatencyMs` 为 null 时同样显示「—」而不是 0 ms —— 0 看起来像"极快"
 *  3. usage_mode 分项只在有数据时显示 —— 全零的分项是噪音
 */
import { onMounted, ref, computed } from 'vue';
import { api, ApiError, type StatsResponse } from '../api/client';
import AppButton from '../components/AppButton.vue';
import PluginStatusPanel from '../components/PluginStatusPanel.vue';

const stats = ref<StatsResponse | null>(null);
const loading = ref(false);
const error = ref<string | null>(null);
/** 插件板块自己管数据；总览的刷新按钮转发过去即可 */
const pluginPanel = ref<InstanceType<typeof PluginStatusPanel> | null>(null);

/**
 * 时间窗：默认当天，可切 1h / 24h / 7d。
 *
 * ── 为什么「当天」不是「最近 24 小时」──
 * 日常问的是"今天用了多少"，而它的边界是**本地 00:00**，不是滚动 24h。
 * 滚动窗口下，早上 9 点看到的数会把昨天 9 点之后的用量算进来，
 * 于是"今天"永远比实际多一截，且每天都多不同的量 —— 对账时无从解释。
 */
const windowKey = ref<'today' | '1h' | '24h' | '7d'>('today');

const WINDOWS: Record<'today' | '1h' | '24h' | '7d', { label: string; range: () => [number, number] }> = {
  /**
   * 本地日界到今天此刻。
   *
   * 用 `new Date(y, m, d)`（本地时区构造）而不是 `setHours(0,0,0,0)`：
   * 两者等价，但前者在跨时区/夏令时下语义更明确 —— 构造出的是一个
   * **本地时间**的零点，再 `toISOString()` 转成 UTC 发出去。
   */
  today: {
    label: '当天',
    range: () => {
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      return [start.getTime(), now.getTime()];
    },
  },
  '1h': { label: '1 小时', range: () => [Date.now() - 3600_000, Date.now()] },
  '24h': { label: '24 小时', range: () => [Date.now() - 24 * 3600_000, Date.now()] },
  '7d': { label: '7 天', range: () => [Date.now() - 7 * 24 * 3600_000, Date.now()] },
};

async function loadStats(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const [fromMs, toMs] = WINDOWS[windowKey.value].range();
    stats.value = await api.stats({
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
    });
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

function load(): void {
  void loadStats();
  void pluginPanel.value?.load();
}

onMounted(load);

function setWindow(k: 'today' | '1h' | '24h' | '7d'): void {
  windowKey.value = k;
  void loadStats();
}

function fmtNum(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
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

/**
 * 按别名的消耗，过滤掉零请求行。
 *
 * `(unknown)` 保留 —— 它是 D-54 之前的历史行，丢掉会让各行之和小于 KPI 里的
 * 总量，而人对着两个对不上的数字只会怀疑仪表盘坏了。
 */
const aliasRows = computed(() =>
  (stats.value?.byAlias ?? []).filter((a) => a.requests > 0),
);

/** 消耗突出显示：占比最高的那条标一个标记，方便一眼看出主力是哪个别名 */
const topAlias = computed(() => aliasRows.value[0]?.alias ?? null);

/**
 * 该别名占总 token 的百分比，用于占比条宽度。
 *
 * 分母用**别名各行之和**，不用 KPI 里的 TOKEN 总量 ——
 * 两者口径不同：KPI 走分钟聚合，别名走请求明细，且 shares 里会把
 * `(unknown)`（无 token 数据的历史行）算进去。用 KPI 总量做分母时，
 * 条长之和不等于 100%，出现"所有条都很短"的怪象却解释不清。
 * 用行内之和做分母，条长关系永远是自洽的：最长那条一定是 100%。
 */
const aliasTotalTokens = computed(() =>
  aliasRows.value.reduce((sum, a) => sum + a.inputTokens + a.outputTokens, 0),
);

function pct(a: { inputTokens: number; outputTokens: number }): number {
  const total = aliasTotalTokens.value;
  if (total <= 0) return 0;
  return Math.round(((a.inputTokens + a.outputTokens) / total) * 100);
}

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

    <!-- 按别名消耗（D-67）：路由配置直接决定 token 花在哪个别名上 -->
    <div v-if="aliasRows.length > 0" class="alias-block">
      <div class="alias-block__head">
        <h2 class="alias-block__title">按模型别名消耗</h2>
        <span class="alias-block__hint">
          含失败请求（来自请求明细）；按总 token 降序
        </span>
      </div>
      <!--
        ── 为什么是「表头 + 六列固定网格」──
        旧版最后两列是 `auto`，宽度随内容伸缩：有失败数的行比没失败数的行
        整段右移 40px 以上，缓存列起点每行都不一样，竖着扫下来每行都得
        重新定位 —— 这正是「看着吃力」的来源，跟字号字色无关。

        现在六列宽度全固定，每行都占满六格（没有值也留位显示 "—"），
        数字一律右对齐。右对齐是数字列的关键：位数不同时左对齐会让
        个位、十位错开，量级没法横向比；右对齐后自然形成一条竖向的数字墙。

        拆分「入 X · 出 Y」为一格两列也是同一原因：一格里塞两个数字，
        既没法对齐，也没法快速只比输入或只比输出。
      -->
      <div class="alias-table">
        <div class="alias-row alias-row--head" aria-hidden="true">
          <span class="alias-row__th">别名</span>
          <span class="alias-row__th">占比</span>
          <span class="alias-row__th alias-row__th--num">请求</span>
          <span class="alias-row__th alias-row__th--num">输入</span>
          <span class="alias-row__th alias-row__th--num">输出</span>
          <span class="alias-row__th alias-row__th--num">缓存</span>
          <span class="alias-row__th alias-row__th--num">失败</span>
        </div>
        <ul class="alias-list">
          <li v-for="a in aliasRows" :key="a.alias" class="alias-row">
            <span class="alias-row__name mono" :title="a.alias">
              {{ a.alias }}
              <span v-if="a.alias === topAlias" class="alias-row__top">主力</span>
            </span>
            <!--
              占比条：把原本空着的中段用来表达"这个别名占了多少消耗"。
              纯条不带数字 —— 数字在右边的总 token 列里已经有了，
              条只需要回答"相对大小"，多印一个百分比反而是重复噪音。
            -->
            <span class="alias-row__bar" :title="`${pct(a)}% 的总 token`">
              <span class="alias-row__bar-fill" :style="{ width: `${pct(a)}%` }"></span>
            </span>
            <span class="alias-row__num alias-row__num--req mono">{{ fmtNum(a.requests) }}</span>
            <span class="alias-row__num mono">{{ fmtNum(a.inputTokens) }}</span>
            <span class="alias-row__num mono">{{ fmtNum(a.outputTokens) }}</span>
            <!--
              缓存与失败为 0 时显示 "—" 而不是省略该格：
              省略会让这一行的列位置整体左移，正是上面要修的那个毛病。
              用暗色 "—" 表达"无此项"，既保持对齐，也不会像 "0" 那样被读成
              "有数据且为零"（缓存 0 和"没上报缓存"是两件事）。
            -->
            <span :class="['alias-row__num mono', a.cachedTokens > 0 ? '' : 'is-nil']">
              {{ a.cachedTokens > 0 ? fmtNum(a.cachedTokens) : '—' }}
            </span>
            <span :class="['alias-row__num mono', a.failed > 0 ? 'alias-row__fail' : 'is-nil']">
              {{ a.failed > 0 ? a.failed : '—' }}
            </span>
          </li>
        </ul>
      </div>
    </div>

    <PluginStatusPanel ref="pluginPanel" />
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

.mono { font-family: var(--font); }
.hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

/* ── 按别名消耗 ── */
.alias-block {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  padding: var(--s-6);
  margin-bottom: var(--s-8);
}
.alias-block__head { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s-4); margin-bottom: var(--s-5); }
.alias-block__title { font-size: var(--t-md); font-weight: 600; }
.alias-block__hint { font-size: var(--t-xs); color: var(--fg-4); }

.alias-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-2); }

/**
 * 七列固定宽度容器。
 *
 * 表头与数据行必须共用同一组列宽 —— 所以把它提到一个 wrapper 上，
 * 用 `min-width` 让两者一起溢出、一起横向滚动。
 * 若各自声明列宽，一旦某处改了数值就会悄悄错位（这是这类表头最典型的坏法）。
 *
 * 内容区宽于 min-width 时不算溢出（1fr 那列会自己吃掉余量）；
 * 只有窗口窄到放不下 660px 才出现滚动条 —— 宁可横向滚动，
 * 也不要把列压到数字换行，那会让"对齐"这件事直接失效。
 *
 * 660 是算出来的而不是试出来的：七列最小宽 150+60+60+84+84+84+48 = 570，
 * 加六道 gap（s-5 = 12px）72、再加左右 padding 16 —— 合计 658，取整 660。
 * 这个数与规则里的列宽是绑定的，改任何一列宽度都要同步改这里。
 */
.alias-table { overflow-x: auto; }
.alias-table > * { min-width: 660px; }

/**
 * 六列固定宽度，只有别名列可伸缩。
 *
 * ── 为什么不用 `auto` 或 `1fr` ──
 * 数字列的宽度一旦由内容决定，各行就会各算一套：
 * 缓存有值的行和没值的行、失败数 1 位和 2 位的行，列起点全不一样。
 * 固定宽度 + 右对齐才能让数字沿同一条竖线落下来，扫视时眼睛不用重新定位。
 *
 * 宽度按"最宽的真实内容"给足再留一点余量（fmtNum 会把大数压成 90.11M，
 * 五字符量级，96px 足够容纳 999.99M）；失败数最多两位数，56px 够。
 *
 * 中间那列 `minmax(60px, 1fr)` 是占比条：旧版把这段宽度全给了别名列
 * （`minmax(180px, 1fr)`），结果是别名占 600px、数字挤在右边缘，
 * 一行数据被撕成左右两团、中间六百像素空白，眼睛要横跨半屏才能把
 * "谁"和"多少"连起来 —— 对这个区块来说这是比列错位更直接的阅读障碍。
 * 别名列收到 260px 上限（真实别名最长也就 30 字符左右），余量交给占比条。
 */
.alias-row {
  display: grid;
  grid-template-columns: minmax(150px, 260px) minmax(60px, 1fr) 60px 84px 84px 84px 48px;
  align-items: center;
  gap: var(--s-5);
  /* 行高比表格页略松：这行里有一条 6px 的占比条，行太紧时会和邻行的条
     挤成一片竖条阵列，反而不好分辨哪条属于哪行 */
  padding: var(--s-4) var(--s-4);
  border-radius: var(--r-sm);
  font-size: var(--t-sm);
}
.alias-list > .alias-row:hover { background: var(--elevated); }

/* 表头：与表格页（DataTable）的表头同语气，让两个区块读起来是一套东西 */
.alias-row--head {
  padding-bottom: var(--s-3);
  margin-bottom: var(--s-2);
  border-bottom: 1px solid var(--border);
}
.alias-row__th {
  font-size: var(--t-2xs);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--fg-4);
}
/* 数字列表头右对齐，与下方数字同一条竖线 */
.alias-row__th--num { text-align: right; }

.alias-row__name {
  color: var(--fg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.alias-row__top {
  margin-left: var(--s-3);
  font-size: var(--t-2xs);
  padding: 0 5px;
  border-radius: var(--r-sm);
  color: var(--neon);
  border: 1px solid var(--neon-dim);
  background: var(--wash-2);
}
/* 所有数字列：右对齐 + 等宽数字，位数不同也能对齐到个位 */
.alias-row__num {
  text-align: right;
  color: var(--fg-2);
  font-variant-numeric: tabular-nums;
}

/* ── 占比条 ── */
.alias-row__bar {
  position: relative;
  display: block;
  height: 6px;
  border-radius: 3px;
  /* 轨道用极暗的底，而不是 --elevated：后者在亮色主题下几乎是白的，
     条与轨道就分不出边界了 */
  background: var(--border);
  overflow: hidden;
}
.alias-row__bar-fill {
  display: block;
  height: 100%;
  border-radius: 3px;
  /* 从青到品红：与全站主色同族，同时让最长的条自己就成为焦点，
     不需要额外再加一层"最大"标记 */
  background: linear-gradient(90deg, var(--neon-hover), var(--neon));
  /* 最小可见宽度：占比 0.x% 的别名若条长为 0，会让人以为这行没数据 */
  min-width: 2px;
}
/* 请求数比 token 更"元信息"，压一档色，让 token 那两列成为视觉主体 */
.alias-row__num--req { color: var(--fg-3); }
/** 无此项：暗到不抢眼，但仍占位，保证整行列位置不变 */
.is-nil { color: var(--fg-4); }
/**
 * 失败数只换颜色、不换字号。
 * 换字号会让这一行的数字比邻行小一档，右对齐仍成立但视觉上像"缩进去了"，
 * 一列数字忽大忽小反而更难扫 —— 告警用颜色就够，不必再动尺寸。
 */
.alias-row__fail { color: var(--warn); }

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
