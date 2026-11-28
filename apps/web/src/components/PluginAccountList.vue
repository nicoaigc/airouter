<script setup lang="ts">
/**
 * 插件账号列表抽屉（D-37 / D-41）。
 *
 * ── 这里是运行时插件**唯一**的登录入口 ──
 * 层级是「插件 → 账号 → 登录」：账号是容器（一个 accounts 行、一份独立凭据），
 * 登录是这个容器上的动作。所以登录按钮只出现在**账号行内**。
 *
 * 曾经卡片上还有一个不指定账号的「登录」，实际隐式登录 `default` 槽位：
 * 多账号下它说不清登的是谁，还会安静改掉那个账号的凭据 ——
 * 而界面上两个按钮平级，使用者没有任何线索知道它们的区别。D-41 删掉了它。
 *
 * 所有操作都按 (provider, slot) 定位：登出、启停、删除都只影响一个账号。
 * 列表只读摘要（loggedIn / accountId / expired），token 永不进浏览器。
 */
import { onMounted, ref, computed, nextTick } from 'vue';
import {
  api, ApiError,
  type PluginAccountView, type PluginSummary, type PluginAccountActionResult,
} from '../api/client';
import AppButton from './AppButton.vue';
import AppSelect from './AppSelect.vue';
import PluginLoginDrawer from './PluginLoginDrawer.vue';
import { toast, confirm } from '../state/ui';

const props = defineProps<{ plugin: PluginSummary }>();
const emit = defineEmits<{ close: []; changed: [] }>();

const accounts = ref<PluginAccountView[]>([]);
const loading = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const showAdd = ref(false);
const newName = ref('');
const newProvider = ref('');
const loginTarget = ref<PluginAccountView | null>(null);
/**
 * 正在改名的账号（只可能有一个）。
 *
 * 用行内编辑而不是弹窗：改名是个小动作，弹一个居中的确认框会把
 * "刚刚那句话写错了，改一个字"的体验变成一次流程。同一时刻只允许一行
 * 处于编辑态 —— 否则多个输入框同时存在时，回车提交的是哪一个会含糊。
 */
const editingPk = ref<string | null>(null);
const editingName = ref('');

/**
 * 额度 / 签到的结果，按 accountPk 缓存（D-46）。
 *
 * ── 为什么不自动加载 ──
 * 查额度会真的发一次上游请求（可能几秒）。打开抽屉就替每个账号查一遍，
 * 既慢又白烧请求 —— 而多数时候使用者并不看额度。
 * 所以是显式点击，结果留在这一份缓存里，直到他刷新或再点一次。
 */
const usageByPk = ref<Record<string, PluginAccountActionResult>>({});
/** 正在查/正在签的账号（同一时刻只允许一个动作在飞） */
const actingPk = ref<string | null>(null);

const providers = computed(() => props.plugin.providers ?? []);

/** 通道下拉选项：非原生下拉要 value/label 结构，通道名两者相同 */
const providerOptions = computed(() => providers.value.map((p) => ({ value: p, label: p })));

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const r = await api.listPluginAccounts(props.plugin.id);
    accounts.value = r.data;
    if (!newProvider.value) newProvider.value = providers.value[0] ?? '';
    /**
     * 零账号时直接展开新增表单（D-43）。
     *
     * 启用插件不再自动建账号 —— 通道由使用者自己选。此时若仍让他在
     * "空列表 + 一个『+ 新增账号』按钮"前面停一下，等于把刚省掉的
     * 一步又还给他。直接把表单摆出来，让"建账号 = 选通道"成为唯一入口。
     */
    if (accounts.value.length === 0) showAdd.value = true;
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
  }
}

onMounted(() => void load());

/** 新建账号后直接打开登录抽屉 —— 只建不登的账号对用户没有意义 */
async function add(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    const r = await api.createPluginAccount(props.plugin.id, {
      ...(newName.value.trim() ? { name: newName.value.trim() } : {}),
      ...(newProvider.value ? { provider: newProvider.value } : {}),
    });
    newName.value = '';
    showAdd.value = false;
    toast('账号已创建，请对它发起登录', 'ok');
    emit('changed');
    await load();
    loginTarget.value = r.data;
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function toggle(a: PluginAccountView): Promise<void> {
  const next = a.status === 'active' ? 'disabled' : 'active';
  busy.value = true;
  error.value = null;
  try {
    await api.setPluginAccountStatus(props.plugin.id, a.accountPk, next);
    toast(next === 'active' ? '账号已启用' : '账号已停用', 'ok');
    emit('changed');
    await load();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

/**
 * 进入改名态，预填当前名称。
 *
 * 预填而不是清空：多数改名是「在这条的基础上改一点」，
 * 清空会让人以为要重打一遍，也容易把通道信息一起丢掉。
 *
 * 进入后自动聚焦并全选 —— 改名最常见的动作就是整条替换，
 * 全选之后直接打字即可，不必先按一次 Ctrl+A。
 */
function startEdit(a: PluginAccountView): void {
  editingPk.value = a.accountPk;
  editingName.value = a.name;
  void nextTick(() => {
    renameInput.value?.focus();
    renameInput.value?.select();
  });
}

/** 函数 ref：输入框随 `v-if` 挂载/卸载，这里只记住当前那一个 */
const renameInput = ref<HTMLInputElement | null>(null);
function focusRenameInput(el: unknown): void {
  renameInput.value = (el as HTMLInputElement | null) ?? null;
}

function cancelEdit(): void {
  editingPk.value = null;
  editingName.value = '';
}

/**
 * 提交改名。
 *
 * 三条与后端一致的本地前置校验 —— 不是为了替代服务端，而是为了让
 * "点了没反应"不发生：空名、纯空格、超长都在这里直接给一句话，
 * 不必等一次往返再显示错误。
 */
async function saveName(a: PluginAccountView): Promise<void> {
  const next = editingName.value.trim();
  if (next.length === 0) {
    error.value = '账号名称不能为空';
    return;
  }
  if (next.length > 64) {
    error.value = '账号名称不能超过 64 个字符';
    return;
  }
  /** 没变就只退出编辑态：不必为一次「打开又关掉」写库，也不必弹 toast */
  if (next === a.name) {
    cancelEdit();
    return;
  }
  busy.value = true;
  error.value = null;
  try {
    await api.renamePluginAccount(props.plugin.id, a.accountPk, next);
    cancelEdit();
    toast(`已改名为「${next}」`, 'ok');
    /**
     * 通知外层刷新：插件卡片上的账号概况用的也是这些行，
     * 只更新抽屉内的数组会让两处显示的账号名不一致。
     */
    emit('changed');
    await load();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

/**
 * 查额度。
 *
 * ── 为什么失败也要把结果留下 ──
 * 失败原因本身是信息（"这个插件没有额度查询""凭据过期了""没登录"），
 * 弹个 toast 就消失等于让使用者什么都记不住。所以 `ok=false` 也存下来，
 * 在账号行下方原地显示。
 */
async function loadUsage(a: PluginAccountView): Promise<void> {
  actingPk.value = a.accountPk;
  error.value = null;
  try {
    const r = await api.pluginAccountUsage(props.plugin.id, a.accountPk);
    usageByPk.value = { ...usageByPk.value, [a.accountPk]: r };
    if (!r.ok) error.value = r.message ?? '查额度失败';
  } catch (e) {
    error.value = errText(e);
  } finally {
    actingPk.value = null;
  }
}

/**
 * 手动签到。
 *
 * ── 签完必须重查额度 ──
 * 签到会改余额与签到状态，不重查的话界面上那个数字就是过期快照 ——
 * 而"我刚签了但余额没变"正是最容易被当成 bug 的现象。
 *
 * ── 不做自动重试 ──
 * 失败可能发生在"上游已受理、响应丢了"之后。重试会得到"今日已领"，
 * 让使用者以为签到失败。点一次，看结果。
 */
async function doCheckin(a: PluginAccountView): Promise<void> {
  actingPk.value = a.accountPk;
  error.value = null;
  try {
    const r = await api.pluginAccountCheckin(props.plugin.id, a.accountPk);
    /**
     * ── 文案必须覆盖真实插件给出的全部 outcome ──
     * 我最初只写了 claimed / already / ineligible / failed，而真机
     * autoclaw 返回的是 `done`（今日已签）—— 落进 fallback 变成泛泛的
     * "已签到"，但 `done` 与 `claimed` 是两件事：
     * 前者是"今天早就签过了，这次什么都没发生"，后者是"刚刚领到了"。
     * 把前者说成后者会让使用者以为积分到账了。
     *
     * 实测值域（autoclaw + minimax）：
     *   claimed   刚刚领到（credit 是本次所得）
     *   done      今天已经签过（credit 是当日已得，不是本次）
     *   inactive  当天还没开始 / 活动未开放
     *   ineligible 这个账号不参与签到
     *   failed    失败
     */
    const said: Record<string, string> = {
      claimed: '签到成功',
      done: '今天已经签过了',
      inactive: '现在还不能签（活动未开始）',
      ineligible: '这个账号不参与签到',
      failed: '签到失败',
    };
    const label = r.ok ? (said[r.outcome ?? ''] ?? '已签到') : (r.message ?? '签到失败');
    /* `done` 也带 credit，但那不是本次所得 —— 不能说"签到成功" */
    toast(label, r.ok && r.outcome !== 'failed' ? 'ok' : 'bad');
    if (!r.ok) error.value = r.message ?? '签到失败';
    /* 签到后刷新额度：余额与签到状态都变了 */
    await loadUsage(a);
  } catch (e) {
    error.value = errText(e);
  } finally {
    actingPk.value = null;
  }
}

/**
 * 把插件返回的额度渲染成若干行 key-value。
 *
 * ── 为什么是"尽量识别"而不是强类型 ──
 * 三家插件形状完全不同：minimax 给 `plan` / `balance` / `windows`，
 * autoclaw 给总余额 + 命名钱包，workbuddy 给免费窗口与企业额度。
 * 套统一结构只能做有损映射，丢掉的恰好是细节。
 * 所以：认识 `plan` / `balance` / `windows` / `user` 就画得好看，
 * 其余字段原样列出 —— 任何插件都能显示，哪怕我们没见过它。
 */
const KNOWN_KEYS = new Set(['plan', 'balance', 'windows', 'user', 'error', 'signIn', 'until']);

function usageLines(a: PluginAccountView): Array<{ label: string; value: string }> {
  const r = usageByPk.value[a.accountPk];
  if (!r?.ok || !r.data) return [];
  const d = r.data;
  const out: Array<{ label: string; value: string }> = [];
  if (typeof d.plan === 'string') out.push({ label: '套餐', value: d.plan });
  if (typeof d.until === 'string') out.push({ label: '有效期至', value: d.until.slice(0, 19).replace('T', ' ') });
  if (typeof d.user === 'string') out.push({ label: '账号', value: d.user });

  const b = d.balance;
  if (b && typeof b === 'object') {
    const bb = b as Record<string, unknown>;
    const rem = bb.remaining ?? bb.balance;
    const tot = bb.total;
    if (rem !== undefined) {
      out.push({
        label: '余额',
        value: tot !== undefined ? `${String(rem)} / ${String(tot)}` : String(rem),
      });
    }
  } else if (b !== undefined && b !== null) {
    out.push({ label: '余额', value: String(b) });
  }

  /* 不认识的顶层字段原样列出（数组/对象用 JSON，至少不会显示 [object Object]） */
  for (const [k, v] of Object.entries(d)) {
    if (KNOWN_KEYS.has(k) || k === 'windows') continue;
    if (v === null || v === undefined) continue;
    out.push({
      label: k,
      value: typeof v === 'object' ? JSON.stringify(v).slice(0, 120) : String(v),
    });
  }
  return out;
}

/**
 * 额度窗口（配额进度条）。
 *
 * ── 为什么三种形态都要认 ──
 * 真实插件给出的窗口不止"已用/总量"一种。autoclaw 实测返回：
 *   { name: "每日签到", display: "今日已签 ✓ +200", aside: true }
 *   { name: "积分余额", balance: 6337, unit: "积分" }
 *   { name: "活动积分", display: "剩 5,000（每周限时激励）…", aside: true }
 * 只按 used/total 画条会把 `display` 与 `balance` 全丢掉 ——
 * 而"今日已签 ✓"正是使用者最想看到的那一行。
 * 所以：有 used/total 就画条；没有就把 display 或 balance+unit 原样显示。
 */
function usageWindows(a: PluginAccountView): Array<{
  name: string;
  used: number | null;
  total: number | null;
  text: string | null;
  aside: boolean;
}> {
  const r = usageByPk.value[a.accountPk];
  const w = r?.data?.windows;
  if (!Array.isArray(w)) return [];
  return w.map((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const used = typeof o.used === 'number' ? o.used : null;
    const total = typeof o.total === 'number' ? o.total : null;
    const display = typeof o.display === 'string' ? o.display : null;
    const bal = o.balance;
    const text = display
      ?? (bal !== undefined
        ? `${typeof bal === 'number' ? bal.toLocaleString() : String(bal)} ${String(o.unit ?? '')}`.trim()
        : null);
    return {
      name: String(o.name ?? o.label ?? `窗口 ${i + 1}`),
      used,
      total,
      text: used !== null && total !== null ? null : text,
      aside: o.aside === true,
    };
  });
}

/** 进度百分比。`used` 可能大于 `total`（超额），夹到 100 免得画出格 */
function pct(used: number | null, total: number | null): number {
  if (used === null || total === null || total <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / total) * 100)));
}

async function logout(a: PluginAccountView): Promise<void> {
  const ok = await confirm({
    title: `登出「${a.name}」？`,
    detail: '只清除这个账号的凭据，其它账号不受影响；账户与别名绑定都会保留，重新登录即可恢复。',
    confirmText: '登出',
    danger: true,
  });
  if (!ok) return;
  busy.value = true;
  error.value = null;
  try {
    await api.logoutPlugin(props.plugin.id, a.provider ?? undefined, a.slot);
    toast('已登出该账号', 'ok');
    emit('changed');
    await load();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function remove(a: PluginAccountView): Promise<void> {
  const ok = await confirm({
    title: `删除账号「${a.name}」？`,
    detail: '账户、它下面的 Key、挂在它上面的别名绑定，以及这个账号的凭据都会被删除。这个操作不可撤销。',
    confirmText: '删除账号',
    danger: true,
  });
  if (!ok) return;
  busy.value = true;
  error.value = null;
  try {
    const r = await api.deletePluginAccount(props.plugin.id, a.accountPk);
    toast(`账号已删除，连带 ${r.removedBindings} 条别名绑定`, 'ok');
    emit('changed');
    await load();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function stateText(a: PluginAccountView): string {
  if (a.status !== 'active') return '已停用';
  /* 过期但能真续期（有 refresh token 且插件有 refresh 钩子）= 后台会静默续期，按可用算。
     续不了（如无 refresh 的 IDE 登录、插件没实现 refresh）才是真的要重新登录 */
  if (a.expired === true && a.canAutoRefresh !== true) return '凭据已过期';
  return a.loggedIn ? '已登录' : '待登录';
}

/** 关登录抽屉时重新拉一次：登录/登出都可能已经改了这个账号的凭据 */
function closeLogin(): void {
  loginTarget.value = null;
  void load();
}
</script>

<template>
  <!--
    ⚠️ 两个抽屉必须是**同级**，不能嵌套。

    ── 为什么（这是"点登录没反应"的真因）──
    原先登录抽屉写在下面这个 `.overlay` 内部。`position: fixed` 的元素
    若祖先建立了层叠上下文（这里 `.overlay` 自带 `z-index: 40`），
    子元素的 `z-index: 150` **只在父上下文内部比较**，永远压不过父级 ——
    于是登录抽屉被账号遮罩整片盖住。点了按钮，`loginTarget` 确实被赋值、
    组件也确实挂载了，但视觉上什么都没出现，看起来就是"没反应"。

    同级之后各自的 z-index 在同一个上下文里比较，150 才能盖住 40。
  -->
  <div class="acct-overlay" @click.self="emit('close')">
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="插件账号">
      <header class="drawer__head">
        <div>
          <h2 class="drawer__title">{{ plugin.id }} · 账号</h2>
          <p class="drawer__sub">
            一个账号 = 一份独立凭据。先有账号，再对它登录；同一插件的多个账号各自独立登录、独立启停。
            选路按账户分别展开候选。
          </p>
        </div>
        <AppButton variant="ghost" @click="emit('close')">关闭</AppButton>
      </header>

      <div class="drawer__body">
        <div v-if="error" class="err" role="alert">{{ error }}</div>
        <div v-if="loading && accounts.length === 0" class="hint">正在读取账号…</div>

        <div v-if="!loading && accounts.length === 0" class="card empty">
          <p class="card__hint">
            还没有账号。账号是登录的容器 —— 先创建一个账号、选好登录通道，再对它发起登录。
          </p>
          <p class="card__hint">
            启用插件不会自动建账号：一个插件可能同时声明国内 / 国际两条通道，
            用哪一条只有你知道（D-43）。
          </p>
        </div>

        <div v-for="a in accounts" :key="a.accountPk" class="acct">
          <div class="acct__top">
            <!--
              改名：行内输入，回车提交、Esc 取消。
              没有编辑态时名称本身就是触发点（点名字改名），
              因为"账号名"是这一行里唯一可以改的东西 ——
              通道与槽位都是只读的。
            -->
            <div v-if="editingPk === a.accountPk" class="acct__rename">
              <input
                v-model="editingName"
                class="input acct__rename-input"
                maxlength="64"
                placeholder="账号名称"
                :disabled="busy"
                @keydown.enter.prevent="saveName(a)"
                @keydown.esc.prevent="cancelEdit"
                :ref="focusRenameInput"
              />
              <AppButton variant="primary" :disabled="busy" :loading="busy" @click="saveName(a)">
                保存
              </AppButton>
              <AppButton variant="ghost" :disabled="busy" @click="cancelEdit">取消</AppButton>
            </div>
            <template v-else>
              <button
                class="acct__name acct__name--editable"
                type="button"
                :disabled="busy"
                :title="`点击改名（当前：${a.name}）`"
                @click="startEdit(a)"
              >{{ a.name }}</button>
            </template>
            <span :class="['tag', a.loggedIn && a.status === 'active' ? 'tag--ok' : 'tag--off']">
              {{ stateText(a) }}
            </span>
          </div>
          <p class="acct__meta mono">
            {{ a.provider ?? '—' }} · {{ a.slot }}
            <template v-if="a.accountId"> · {{ a.accountId }}</template>
            <template v-if="a.expired === true && a.canAutoRefresh !== true"> · 已过期 · 需重登</template>
            <template v-else-if="a.expired === true"> · 自动续期（后台进行中）</template>
          </p>
          <div class="acct__ops">
            <!--
              登录是本行账号的**主操作**：待登录时给实心按钮，已登录时降为「重新登录」。
              这样"要登录的是哪个账号"永远不需要猜。
            -->
            <AppButton
              :variant="a.loggedIn ? 'subtle' : 'primary'"
              :disabled="busy || actingPk === a.accountPk"
              @click="loginTarget = a"
            >{{ a.loggedIn ? '重新登录' : '登录这个账号' }}</AppButton>
            <!--
              额度与签到（D-46）：只有已登录才有意义 ——
              没有凭据时上游什么都查不到。
            -->
            <AppButton
              v-if="a.loggedIn"
              variant="subtle"
              :disabled="busy || actingPk === a.accountPk"
              :loading="actingPk === a.accountPk && !usageByPk[a.accountPk]"
              @click="loadUsage(a)"
            >查额度</AppButton>
            <!--
              签到按钮只在 provider 真有 checkin 钩子时出现。
              能力由后端按 provider 判定（canCheckin），与自动签到同源 ——
              前端不自己猜插件名，也不靠"支持签到"的插件级标签一刀切。
              没有钩子的账号点了只会得到失败提示，留着按钮反而像网关故障。
            -->
            <AppButton
              v-if="a.loggedIn && a.canCheckin"
              variant="subtle"
              :disabled="busy || actingPk === a.accountPk"
              @click="doCheckin(a)"
            >{{ usageByPk[a.accountPk] ? '重新签到' : '签到' }}</AppButton>
            <AppButton variant="subtle" :disabled="busy" @click="toggle(a)">
              {{ a.status === 'active' ? '停用' : '启用' }}
            </AppButton>
            <AppButton
              variant="ghost"
              :disabled="busy || !a.loggedIn"
              @click="logout(a)"
            >登出</AppButton>
            <AppButton variant="danger" :disabled="busy" @click="remove(a)">删除</AppButton>
          </div>

          <!--
            额度结果原地展开，不用弹窗：查完就想顺手点一下签到，
            弹窗会挡住那个按钮。失败也留在这里 —— 原因本身就是信息。
          -->
          <div v-if="usageByPk[a.accountPk]" class="usage">
            <template v-if="usageByPk[a.accountPk]!.ok">
              <dl v-if="usageLines(a).length" class="usage__grid">
                <template v-for="line in usageLines(a)" :key="line.label">
                  <dt>{{ line.label }}</dt>
                  <dd>{{ line.value }}</dd>
                </template>
              </dl>
              <div v-for="w in usageWindows(a)" :key="w.name" :class="['usage__win', { 'usage__win--aside': w.aside }]">
                <div class="usage__win-head">
                  <span>{{ w.name }}</span>
                  <span v-if="w.used !== null && w.total !== null" class="mono">
                    {{ w.used }} / {{ w.total }}
                  </span>
                </div>
                <div v-if="w.used !== null && w.total !== null" class="usage__bar">
                  <div class="usage__bar-fill" :style="{ width: `${pct(w.used, w.total)}%` }" />
                </div>
                <p v-else-if="w.text" class="usage__win-text">{{ w.text }}</p>
              </div>
            </template>
            <p v-else class="usage__err">
              {{ usageByPk[a.accountPk]!.message ?? '查不到额度' }}
              <span class="usage__kind mono">{{ usageByPk[a.accountPk]!.kind }}</span>
            </p>
            <p class="usage__meta">
              {{ usageByPk[a.accountPk]!.latencyMs }} ms
              <template v-if="usageByPk[a.accountPk]!.refreshed"> · 已自动续期凭据</template>
            </p>
          </div>
        </div>

        <div class="add">
          <AppButton variant="ghost" :disabled="busy" @click="showAdd = !showAdd">
            {{ showAdd ? '取消新增' : '+ 新增账号' }}
          </AppButton>
          <div v-if="showAdd" class="add__form">
            <div class="field">
              <label class="field__label" for="acct-name">账号名称（可选，便于区分订阅号）</label>
              <input id="acct-name" v-model="newName" class="input" maxlength="64" placeholder="例如：备用订阅号" />
            </div>
            <!--
              通道选择是这一步的核心（D-43）。多通道时必须显式选；
              单通道时也把通道名摆出来，让人知道这个账号绑定的是哪一条。
            -->
            <div class="field">
              <label class="field__label" for="acct-provider">登录通道</label>
              <AppSelect
                v-if="providers.length > 1"
                id="acct-provider"
                v-model="newProvider"
                aria-label="选择登录通道"
                :options="providerOptions"
              />
              <p v-else class="mono fixed-provider">
                {{ providers[0] ?? '（插件未声明通道）' }}
              </p>
              <p class="field__hint">
                <template v-if="providers.length > 1">
                  本插件声明了 {{ providers.length }} 条通道，各是独立的登录入口。
                  用哪一条由你决定 —— 想两个都用就建两个账号，各选一条。
                </template>
                <template v-else>
                  本插件只有这一条通道，新建的账号会绑定它。
                </template>
              </p>
            </div>
            <p class="card__hint">
              新建的账号初始是「待登录」，创建后会直接打开登录抽屉。凭据只存在服务端。
            </p>
            <AppButton variant="primary" :disabled="busy" :loading="busy" @click="add">创建并登录</AppButton>
          </div>
        </div>
      </div>

      <footer class="drawer__foot">
        <AppButton variant="ghost" :disabled="busy" @click="load">刷新</AppButton>
        <span class="muted">{{ accounts.length }} 个账号</span>
      </footer>
    </aside>
  </div>

  <!-- 同级兄弟：见模板顶部关于层叠上下文的说明 -->
  <PluginLoginDrawer
    v-if="loginTarget"
    :plugin-id="plugin.id"
    :plugin-name="plugin.id"
    :slot="loginTarget.slot"
    :account-name="loginTarget.name"
    :initial-provider="loginTarget.provider ?? undefined"
    @close="closeLogin"
    @changed="void load()"
  />
</template>

<style scoped>
/*
 * 用独立类名而不是裸 `.overlay`：
 * 裸类名会连子组件（PluginLoginDrawer）的根元素一起命中，
 * 两边 `.overlay` 特异性相同，谁最后注入谁赢 —— 这类冲突极难排查，
 * 因为代码看起来完全正常，只有层叠顺序在悄悄改变行为。
 */
.acct-overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 45%); z-index: 40; }
.drawer {
  position: fixed; top: 0; right: 0; bottom: 0; width: min(620px, 100%);
  background: var(--card); border-left: 1px solid var(--border-light);
  display: flex; flex-direction: column;
}
.drawer__head, .drawer__foot {
  display: flex; align-items: center; justify-content: space-between; gap: var(--s-4);
  padding: var(--s-5) var(--s-6); border-bottom: 1px solid var(--border);
}
.drawer__foot { border-bottom: 0; border-top: 1px solid var(--border); }
.drawer__title { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.drawer__sub { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); display: flex; flex-direction: column; gap: var(--s-4); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); font-size: var(--t-sm); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-5); }
.empty { background: color-mix(in srgb, var(--warn) 8%, var(--card)); }
.err { color: var(--bad); font-size: var(--t-sm); }
.hint { color: var(--fg-4); font-size: var(--t-sm); }
.acct { border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-5); }
.acct__top { display: flex; align-items: center; justify-content: space-between; gap: var(--s-3); }
.acct__name { font-size: var(--t-md); color: var(--fg); }
/*
 * 名称是这一行唯一可改的字段，所以要看上去能点：
 * 给下划虚线暗示"可编辑"，hover 变实色。不加边框/背景 ——
 * 否则每行都顶着个按钮，主操作（登录）会被削弱。
 */
.acct__name--editable {
  font: inherit; font-size: var(--t-md); color: var(--fg);
  background: none; border: 0; padding: 0; cursor: text; text-align: left;
  border-bottom: 1px dashed var(--border-light, var(--border));
  max-width: 100%; word-break: break-all;
}
.acct__name--editable:hover:not(:disabled) {
  border-bottom-color: var(--neon); color: var(--neon);
}
.acct__name--editable:focus-visible {
  outline: 2px solid var(--neon); outline-offset: 2px; border-radius: var(--r-sm);
}
.acct__name--editable:disabled { cursor: default; opacity: 0.7; }
.acct__rename { display: flex; align-items: center; gap: var(--s-2); flex: 1; min-width: 0; }
.acct__rename-input { flex: 1; min-width: 0; }
/* 额度结果（D-46）：原地展开在账号行内，不弹窗 */
.usage {
  margin-top: var(--s-4); padding-top: var(--s-4);
  border-top: 1px dashed var(--border);
}
.usage__grid {
  display: grid; grid-template-columns: auto 1fr; gap: var(--s-2) var(--s-4);
  font-size: var(--t-sm);
}
.usage__grid dt { color: var(--fg-4); }
.usage__grid dd { color: var(--fg); word-break: break-all; }
.usage__win { margin-top: var(--s-3); }
.usage__win-head {
  display: flex; justify-content: space-between; gap: var(--s-3);
  font-size: var(--t-sm); color: var(--fg-3);
}
.usage__bar {
  margin-top: var(--s-2); height: 4px; border-radius: 999px;
  background: var(--elevated); overflow: hidden;
}
.usage__bar-fill { height: 100%; background: var(--neon); border-radius: 999px; }
/* aside = 附属信息（签到状态、活动积分）：不抢配额条的注意力 */
.usage__win--aside .usage__win-head { color: var(--fg-4); }
.usage__win-text { margin-top: var(--s-1); font-size: var(--t-sm); color: var(--fg-3); line-height: 1.6; }
.usage__err { font-size: var(--t-sm); color: var(--warn); line-height: 1.7; }
.usage__kind { color: var(--fg-4); }
.usage__meta { margin-top: var(--s-2); font-size: var(--t-sm); color: var(--fg-4); }
.acct__meta { color: var(--fg-4); margin: var(--s-2) 0 var(--s-4); word-break: break-all; }
.acct__ops { display: flex; flex-wrap: wrap; gap: var(--s-2); }
.tag {
  font-size: var(--t-sm); padding: 2px var(--s-3);
  border: 1px solid var(--border); border-radius: 999px; color: var(--fg-4);
}
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--off { color: var(--fg-4); }
.add { border-top: 1px dashed var(--border); padding-top: var(--s-5); }
.add__form { margin-top: var(--s-4); }
.field { display: flex; flex-direction: column; gap: var(--s-3); margin-bottom: var(--s-5); }
.field__label { font-size: var(--t-sm); color: var(--fg-3); }
.field__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; }
.fixed-provider {
  padding: var(--s-3); background: var(--bg); border: 1px solid var(--border);
  border-radius: var(--r-md); color: var(--fg-2);
}
</style>
