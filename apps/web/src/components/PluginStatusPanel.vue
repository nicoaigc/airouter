<script setup lang="ts">
/**
 * 总览页的插件状态板块。
 *
 * 独立成组件有两个原因：总览页本身贴着 800 行门禁（NFR-12），
 * 以及这块的数据域与用量看板完全无关 —— 一个走 /stats，一个走
 * /plugins + 每插件的账号列表 + 签到候选名单。
 *
 * ── 签到：能力 + 当日事实，都是只读 ──
 * 候选名单回答"谁可以签"；签到时落库的快照回答"今天签没签"。
 * 两个端点都不调用插件钩子 —— 打开总览不会因为看签到而打上游。
 * 逐账号查额度虽然也能看出当天状态，但那会真的请求上游，账号一多整页变慢，
 * 上游失败还会污染整页，所以这里只读存档。
 *
 * ── 状态标签统一取自 plugin-status ──
 * 不在本组件里拿 present / authorized / codeLoaded 自己拼状态。
 * 三处各算一次的后果是列表说"未启用"、接口说"成功"、登录说"未加载"。
 */
import { onMounted, ref } from 'vue';
import {
  api, ApiError, type PluginSummary, type PluginAccountView,
} from '../api/client';
import { statusOf } from '../plugin-status';
import {
  pluginCheckinPreview, pluginCheckinStatus,
  type CheckinPreview, type CheckinSkipReason, type CheckinStatusRow,
} from '../api/plugin-checkin';
import DataTable, { type Column } from './DataTable.vue';

/** 表格行：一个插件一行，账号在该行的「账户」列里逐条展示 */
interface PluginCard {
  /** DataTable 的 rowKey 只支持顶层字段，不能写 'plugin.id' */
  id: string;
  plugin: PluginSummary;
  accounts: PluginAccountView[];
  accountsError: string | null;
  checkin: CheckinView;
  /** 当天已落库的签到结论，按 accountPk 在账户列逐条对照 */
  checkinStatuses: CheckinStatusRow[];
}

/**
 * DataTable 的 slot 把 row 标成 unknown，统一在这里收口一次断言，
 * 免得每个 template slot 都写一遍 `as unknown as PluginCard`。
 */
function cardOf(row: unknown): PluginCard {
  return row as PluginCard;
}

/** 版本 + 供应商副信息；在 script 里拼，模板里不必对可选数组做窄化 */
function pluginMetaOf(plugin: PluginSummary): string {
  const providers = plugin.providers?.length ? ` · ${plugin.providers.join(', ')}` : '';
  return `v${plugin.version}${providers}`;
}

/** 列宽对齐别名表：首列给上限，余量交给账户列，账号名被截断就认不出是哪个号了 */
const columns: Column[] = [
  { key: 'plugin', label: '插件', width: 'minmax(150px, 260px)' },
  { key: 'state', label: '状态', width: '104px' },
  { key: 'checkin', label: '签到', width: '150px' },
  { key: 'accounts', label: '账户', width: 'minmax(260px, 1fr)' },
];

/** 签到状态：能力 + 当天落库结论，不调用任何签到钩子 */
interface CheckinView {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'muted';
  /** 悬停说明，把"凭什么这么说"交代清楚 */
  hint: string;
}

const SIGNED_CLASSES = new Set(['claimed', 'already']);

function statusOfAccount(
  statuses: CheckinStatusRow[],
  accountPk: string,
): CheckinStatusRow | undefined {
  return statuses.find((s) => s.accountPk === accountPk);
}

function isSigned(s: CheckinStatusRow): boolean {
  return s.ok && SIGNED_CLASSES.has(s.checkinClass);
}

const pluginCards = ref<PluginCard[]>([]);
const pluginsLoading = ref(false);
const pluginError = ref<string | null>(null);

/**
 * 签到 → 展示。先看候选名单（能力），再看当天快照（事实）。
 *
 * 判定顺序：可签到账号 > 跳过原因 > 不在候选名单。最后一种主要是声明式插件
 * （不进 runtimeRegistry，自然没有签到钩子），如实说"不适用"而不是"失败"。
 */
function checkinViewOf(
  pluginId: string,
  preview: CheckinPreview | null,
  statuses: CheckinStatusRow[],
): CheckinView {
  const candidates = preview?.willCheckin.filter((c) => c.pluginId === pluginId) ?? [];
  const todo = candidates.length;
  if (todo > 0) {
    /** 只看候选账号自己的结论，别把别的插件/已删账号算进来 */
    const mine = statuses.filter((s) => candidates.some((c) => c.accountPk === s.accountPk));
    const signed = mine.filter(isSigned).length;
    const failed = mine.filter((s) => !s.ok || s.checkinClass === 'failed').length;
    const credited = mine.reduce((n, s) => n + (s.credit ?? 0), 0);
    const detail = credited > 0 ? `，当日积分合计 ${credited}` : '';
    if (failed === todo && todo > 0) {
      return {
        label: `${todo} 个账号签到失败`,
        tone: 'bad',
        hint: `今天这 ${todo} 个候选账号的签到都失败了${detail}。把鼠标移到账户行的「签到失败」看具体原因。`,
      };
    }
    if (signed === todo) {
      return {
        label: `已签 ${signed}/${todo}`,
        tone: 'ok',
        hint: `今天所有候选账号都已签到${detail}。只读签到时落的快照，打开页面不会触发上游。`,
      };
    }
    if (failed > 0) {
      return {
        label: `${signed}/${todo} 已签 · ${failed} 失败`,
        tone: 'warn',
        hint: `今天 ${signed} 个已签、${failed} 个失败、${todo - signed - failed} 个未签${detail}。失败原因见账户行。`,
      };
    }
    if (signed > 0) {
      return {
        label: `${signed}/${todo} 已签`,
        tone: 'warn',
        hint: `今天 ${signed} 个已签，还有 ${todo - signed} 个未签${detail}。未签的账号见账户行。`,
      };
    }
    return {
      label: `待签 ${todo} 个账号`,
      tone: 'muted',
      hint: '这些账号有签到钩子且凭据可用，但今天还没有签到结论（自动签到可能还没跑）。',
    };
  }
  const reason: CheckinSkipReason | undefined = preview?.skipped.find((s) => s.pluginId === pluginId)?.reason;
  const byReason: Record<CheckinSkipReason, CheckinView> = {
    no_checkin_hook: { label: '不支持签到', tone: 'muted', hint: '插件没有实现签到钩子，不需要处理。' },
    code_not_loaded: { label: '未加载 · 无法签到', tone: 'warn', hint: '代码未进内存，签到钩子不可用。启用后需重启网关。' },
    no_accounts: { label: '无账号 · 无法签到', tone: 'muted', hint: '插件没有绑定账号，先到插件页添加账号。' },
    no_credentials: { label: '缺凭据 · 无法签到', tone: 'warn', hint: '有账号但凭据不可用，需要先登录对应账号。' },
  };
  return reason ? byReason[reason] : {
    label: '不适用',
    tone: 'muted',
    hint: '该插件不在签到候选名单里（声明式插件没有签到钩子）。',
  };
}

async function load(): Promise<void> {
  pluginsLoading.value = true;
  pluginError.value = null;
  try {
    const [list, preview, status] = await Promise.all([
      api.plugins(),
      // 签到候选是辅助信息：取不到时列表照常显示，签到一栏退化为"不适用"
      pluginCheckinPreview().catch(() => null),
      // 当天签到快照同样只是辅助信息，取不到就退回"待签"，不挡插件列表
      pluginCheckinStatus().catch(() => null),
    ]);
    const statuses = status?.results ?? [];
    pluginCards.value = await Promise.all(list.data.map(async (plugin) => {
      let accounts: PluginAccountView[] = [];
      let accountsError: string | null = null;
      try {
        accounts = (await api.listPluginAccounts(plugin.id)).data;
      } catch (e) {
        // 单个插件的账号读取失败不该让整块插件状态消失
        accountsError = e instanceof ApiError ? e.display : String(e);
      }
      return {
        id: plugin.id,
        plugin,
        accounts,
        accountsError,
        checkinStatuses: statuses,
        checkin: checkinViewOf(plugin.id, preview, statuses),
      };
    }));
  } catch (e) {
    pluginError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    pluginsLoading.value = false;
  }
}

onMounted(load);

/** 供总览页的「刷新」按钮调用；切换时间窗不触发，避免白查账号列表 */
defineExpose({ load });

interface AccountBadge {
  label: string;
  tone: 'ok' | 'warn' | 'bad' | 'off';
  /** 悬停说明：把「凭什么这么说」交代清楚，用户才能确认是否真的没续期 */
  hint?: string;
}

/**
 * 账户状态标签。到期未知（expired=null）时不猜，只显示能确定的事实。
 *
 * ── 续期必须看 canAutoRefresh，不能看 autoRenewable ──
 * 后者只说明库里有 refresh token；插件没实现 auth.refresh 时，投递只会
 * 得到 refresh_failed。把这种账号标成「会自动续期」会让人放弃重新登录。
 */
function accountBadges(a: PluginAccountView, statuses: CheckinStatusRow[]): AccountBadge[] {
  const out: AccountBadge[] = [
    {
      label: a.status === 'active' ? '启用' : '已停用',
      tone: a.status === 'active' ? 'ok' : 'off',
    },
    { label: a.loggedIn ? '已登录' : '未登录', tone: a.loggedIn ? 'ok' : 'warn' },
  ];
  if (a.expired === true) {
    out.push(a.canAutoRefresh
      ? {
          label: '自动续期',
          tone: 'warn',
          hint: '凭据快照已到期，但有 refresh token 且插件实现了续期钩子；后台每分钟检查、提前 10 分钟自动续期，无需发请求触发。',
        }
      : {
          label: '已过期 · 需重登',
          tone: 'bad',
          hint: '凭据已到期，且没有可用的自动续期能力（缺 refresh token，或插件未实现 refresh 钩子）。需要重新登录。',
        });
  } else if (a.canAutoRefresh) {
    out.push({
      label: '自动续期',
      tone: 'ok',
      hint: '有 refresh token 且插件实现了 refresh 钩子；后台每分钟检查、提前 10 分钟自动续期。',
    });
  }

  /** 签到结论只取当天快照；没有钩子/没登录时不猜状态 */
  const checkin = statusOfAccount(statuses, a.accountPk);
  if (checkin) {
    if (isSigned(checkin)) {
      out.push({
        label: `已签${checkin.credit ? ` +${checkin.credit}` : ''}`,
        tone: 'ok',
        hint: `签到结果：${checkin.outcome ?? '已签'}（${checkin.checkedAt}）。只读快照，未触发上游。`,
      });
    } else if (!checkin.ok || checkin.checkinClass === 'failed') {
      out.push({
        label: '签到失败',
        tone: 'bad',
        hint: checkin.message ?? `签到结果：${checkin.outcome ?? '失败'}（${checkin.checkedAt}）`,
      });
    } else {
      out.push({
        label: '无需签到',
        tone: 'off',
        hint: `签到结果：${checkin.checkinClass}（${checkin.checkedAt}）。`,
      });
    }
  } else if (a.canCheckin && a.loggedIn) {
    out.push({ label: '待签到', tone: 'off', hint: '今天还没有签到结论（自动签到可能还没跑）。' });
  }
  return out;
}
</script>

<template>
  <div class="plugin-block">
    <div class="plugin-block__head">
      <h2 class="plugin-block__title">插件</h2>
      <span class="plugin-block__hint">
        每个插件一行 · 账户逐个展示 · 签到为当日已落库的结果（只读，不触发上游）
      </span>
    </div>

    <DataTable
      :columns="columns"
      :rows="pluginCards"
      row-key="id"
      variant="flat"
      :loading="pluginsLoading && pluginCards.length === 0"
      :error="pluginError"
      empty-text="还没有安装插件"
      empty-hint="到「插件」页安装后，会显示在这里。"
      @retry="load"
    >
      <template #plugin="{ row }">
        <div class="cell-plugin">
          <span class="cell-plugin__id mono">{{ cardOf(row).plugin.id }}</span>
          <span class="cell-plugin__meta mono muted">{{ pluginMetaOf(cardOf(row).plugin) }}</span>
        </div>
      </template>

      <template #state="{ row }">
        <!-- 状态文案与色调统一取自 plugin-status，不与插件页各算一套 -->
        <span
          :class="['tag', `tag--${statusOf(cardOf(row).plugin.state).tone}`]"
          :title="statusOf(cardOf(row).plugin.state).hint"
        >{{ statusOf(cardOf(row).plugin.state).label }}</span>
      </template>

      <template #checkin="{ row }">
        <span
          :class="['tag', `tag--${cardOf(row).checkin.tone}`]"
          :title="cardOf(row).checkin.hint"
        >{{ cardOf(row).checkin.label }}</span>
      </template>

      <template #accounts="{ row }">
        <p v-if="cardOf(row).accountsError" class="acct-error">
          账户读取失败：{{ cardOf(row).accountsError }}
        </p>
        <p v-else-if="cardOf(row).accounts.length === 0" class="muted">没有账号</p>
        <ul v-else class="acct-list">
          <li v-for="a in cardOf(row).accounts" :key="a.accountPk" class="acct-row">
            <span class="acct-row__name">{{ a.name }}</span>
            <span class="acct-row__slot mono muted">
              {{ a.provider ?? '—' }}<template v-if="a.slot && a.slot !== 'default'"> / {{ a.slot }}</template>
            </span>
            <span class="acct-row__badges">
              <span
                v-for="b in accountBadges(a, cardOf(row).checkinStatuses)"
                :key="b.label"
                :class="['acct-tag', `acct-tag--${b.tone}`]"
                :title="b.hint"
              >{{ b.label }}</span>
            </span>
          </li>
        </ul>
      </template>
    </DataTable>
  </div>
</template>

<style scoped>
.plugin-block {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  padding: var(--s-6);
  /* 与「按模型别名消耗」区块保持同样的段间距 */
  margin-bottom: var(--s-8);
}
.plugin-block__head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--s-4);
  margin-bottom: var(--s-5);
}
.plugin-block__title { font-size: var(--t-md); font-weight: 600; }
.plugin-block__hint { font-size: var(--t-xs); color: var(--fg-4); }

/* 列表单元格：插件名单行省略，版本/供应商退成副信息 */
.cell-plugin { min-width: 0; }
.cell-plugin__id {
  display: block;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cell-plugin__meta { display: block; font-size: var(--t-xs); margin-top: 2px; }
.tag {
  font-size: var(--t-2xs);
  padding: 2px 6px;
  border: 1px solid var(--border);
  border-radius: var(--r-sm);
  white-space: nowrap;
}
.tag--ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
.tag--warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
.tag--bad { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 40%, transparent); }
.tag--off, .tag--muted { color: var(--fg-4); }

.acct-error { font-size: var(--t-sm); color: var(--bad); }
/* 账户仍逐个展示：账号名、provider/slot、状态标签在同一行里对齐 */
.acct-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-2); }
.acct-row {
  display: grid;
  grid-template-columns: minmax(72px, 1fr) auto auto;
  align-items: center;
  gap: var(--s-3);
  font-size: var(--t-sm);
}
.acct-row__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acct-row__slot { font-size: var(--t-xs); }
.acct-row__badges { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--s-2); }
.acct-tag { font-size: var(--t-2xs); color: var(--fg-4); white-space: nowrap; }
.acct-tag--ok { color: var(--ok); }
.acct-tag--warn { color: var(--warn); }
.acct-tag--bad { color: var(--bad); }
.acct-tag--off { color: var(--fg-4); }

.mono { font-family: var(--font); }
.muted { color: var(--fg-4); }
</style>
