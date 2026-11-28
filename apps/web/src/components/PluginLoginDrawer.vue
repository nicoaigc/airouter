<script setup lang="ts">
/**
 * 运行时插件登录抽屉（D-31）。
 *
 * ── 为什么需要一个独立的轮询式抽屉，而不是"点登录就完事" ──
 * 插件的登录分两种实际形态，**都不是一次请求能完成的**：
 *   `code` 型：后端发短信 → 用户收码 → 提交验证码换 token
 *   `auto` 型：后端起本地 HTTP 服务等浏览器回跳，callback 自身阻塞数分钟
 * 所以这里必须有"会话"概念：发起后拿到 sessionId，然后轮询状态。
 *
 * ── prompts 为什么原样渲染，不做前端校验 ──
 * `type` / `options` / 校验规则都只有插件自己知道（比如"11 位手机号不带 +86"）。
 * 前端复刻一套规则必然漂移，漂移的后果是"前端放过了、插件拒绝"，
 * 而报错落在插件里，使用者看到的是一句莫名其妙的消息。
 * 这里只做**必填非空**这一层，其余交给插件，并把插件原文如实显示。
 *
 * ── token 永远不会出现在这个组件里 ──
 * 服务端的 auth 端点只回摘要（hasAccess / expiresAt / accountId）。
 * 前端拿不到明文，也就不可能误存进 localStorage 或日志。
 */
import { computed, onUnmounted, ref, watch } from 'vue';
import {
  api, ApiError,
  type PluginAuthState, type PluginAuthMethod, type LoginSessionView,
} from '../api/client';
import AppButton from '../components/AppButton.vue';
import AppSelect from '../components/AppSelect.vue';
import { toast } from '../state/ui';

const props = defineProps<{
  pluginId: string;
  pluginName: string;
  /** 目标账号槽位（D-37）；省略 = 单账号时代的 default */
  slot?: string;
  /** 账号显示名，只用于标题，不参与任何请求判断 */
  accountName?: string;
  /** 账号所属通道；传了就锁定，避免登录后凭据写到另一个通道 */
  initialProvider?: string;
}>();
const emit = defineEmits<{ close: []; changed: [] }>();

const state = ref<PluginAuthState | null>(null);
const loading = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);

/** 当前选中的 provider 与登录方式 */
const provider = ref<string>(props.initialProvider ?? '');
/** 老后端没有 slot 字段时按 default 解释，不让界面因字段缺失而显示"未登录" */
const targetSlot = computed(() => props.slot || 'default');
const methodIndex = ref(0);
/** prompts 的输入值，按 `key` 存 */
const inputs = ref<Record<string, string>>({});

/** 进行中的会话 */
const session = ref<LoginSessionView | null>(null);
const code = ref('');
let poller: ReturnType<typeof setInterval> | null = null;

function errText(e: unknown): string {
  return e instanceof ApiError ? e.display : String(e);
}

/** 账号绑定的通道是否真的存在于本插件的登录方式里（决定下拉框能不能锁） */
const boundProviderValid = computed<boolean>(() =>
  Boolean(props.initialProvider)
  && (state.value?.methods ?? []).some((m) => m.provider === props.initialProvider),
);

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const r = await api.pluginAuth(props.pluginId);
    state.value = r;
    /**
     * 默认选第一个**有登录方式**的 provider。
     * 取 `methods[0]` 而不看是否有 methods，会让"第一个 provider 恰好
     * 没配登录方式"时整个抽屉一片空白 —— 而第二个 provider 其实可用。
     *
     * ── 注意这里会**覆盖** `initialProvider`（D-42）──
     * 账户行绑的 provider 若已被清单改名（`mini-max-code` → `minimax-code`），
     * 它就不在 `r.methods` 里。此时必须允许改成真实存在的那个，
     * 否则凭据会写到账户读不到的名字下 —— 表现为"登录走完了还是待登录"。
     */
    if (!provider.value || !r.methods.some((m) => m.provider === provider.value)) {
      const firstUsable = r.methods.find((m) => m.methods.length > 0) ?? r.methods[0];
      provider.value = firstUsable?.provider ?? '';
      methodIndex.value = 0;
      inputs.value = {};
    }
  } catch (e) {
    error.value = errText(e);
  } finally {
    loading.value = false;
  }
}

void load();

/** 当前 provider 下可用的登录方式 */
const methods = computed<PluginAuthMethod[]>(
  () => state.value?.methods.find((m) => m.provider === provider.value)?.methods ?? [],
);

const currentMethod = computed<PluginAuthMethod | null>(() => methods.value[methodIndex.value] ?? null);

/**
 * 下拉选项。两者的 value 都是 string（非原生下拉的天然类型），
 * 所以 methodIndex 那处显式做了 Number() 转换 —— 类型不欺骗。
 */
const providerOptions = computed(() =>
  (state.value?.methods ?? []).map((m) => ({
    value: m.provider,
    label: m.methods.length === 0 ? `${m.provider}（无可用登录方式）` : m.provider,
  })),
);

const methodOptions = computed(() =>
  methods.value.map((m) => ({ value: String(m.index), label: m.label })),
);

/** 切换 provider 时清空输入：不同 provider 的字段完全不同（手机号 vs 下拉选账号） */
watch(provider, () => {
  methodIndex.value = 0;
  inputs.value = {};
  session.value = null;
  code.value = '';
  stopPolling();
});

watch(methodIndex, () => {
  inputs.value = {};
});

/** 该 provider + 该账号槽位是否已登录（有可用凭据且未过期） */
function credentialOf(p: string) {
  return state.value?.credentials.find(
    (c) => c.provider === p && (c.slot ?? 'default') === targetSlot.value,
  ) ?? null;
}

const loggedIn = computed(() => {
  const c = credentialOf(provider.value);
  if (!c?.hasAccess) return false;
  /* `expired === null` 表示没有过期信息 —— 有 token 就当可用，不擅自判死 */
  if (c.expired !== true) return true;
  /* 过期但插件真能续期（有 refresh token 且实现了 refresh 钩子）：仍算已登录。
     只凭 refresh token 不够 —— 没有钩子时投递只会得到 refresh_failed */
  return c.canAutoRefresh === true;
});

const canStart = computed(() => {
  const m = currentMethod.value;
  if (!m || busy.value) return false;
  /* 只校必填非空，规则交给插件（见文件头注释） */
  return (m.prompts ?? []).every((p) => {
    if (!p.key) return true;
    return String(inputs.value[p.key] ?? '').trim() !== '';
  });
});

function stopPolling(): void {
  if (poller) clearInterval(poller);
  poller = null;
}

function isTerminal(s: LoginSessionView | null): boolean {
  return s?.state === 'success' || s?.state === 'failed' || s?.state === 'expired';
}

/**
 * 轮询会话状态。
 *
 * 间隔 1.5s：后端 `code` 型提交后通常秒级完成，`auto` 型要等人在浏览器里操作，
 * 更密没意义、更疏则让人以为卡住。终态立刻停，避免白打请求。
 */
function startPolling(sid: string): void {
  stopPolling();
  poller = setInterval(() => {
    void (async () => {
      try {
        const s = await api.pluginLoginSession(props.pluginId, sid);
        session.value = s;
        if (isTerminal(s)) {
          stopPolling();
          if (s.state === 'success') {
            toast(`已登录 ${s.accountId ?? provider.value}`, 'ok');
            emit('changed');
            await load();
          }
        }
      } catch (e) {
        /* 会话被清理（404）就停轮询，不要把错误刷成一片红 */
        stopPolling();
        if (e instanceof ApiError && e.status === 404) {
          session.value = null;
          error.value = '登录会话已过期，请重新发起登录';
        } else {
          error.value = errText(e);
        }
      }
    })();
  }, 1500);
}

async function startLogin(): Promise<void> {
  const m = currentMethod.value;
  if (!m) return;
  busy.value = true;
  error.value = null;
  try {
    const view = await api.startPluginLogin(props.pluginId, {
      provider: provider.value,
      methodIndex: methodIndex.value,
      inputs: inputs.value,
      slot: targetSlot.value,
    });
    session.value = view;
    code.value = '';
    if (view.state === 'success') {
      toast(`已登录 ${view.accountId ?? provider.value}`, 'ok');
      emit('changed');
      await load();
    } else if (!isTerminal(view)) {
      startPolling(view.sessionId);
    }
  } catch (e) {
    /* 插件用 throw 表达输入错误（"请输入 11 位手机号"），原文就在这里 */
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function submitCode(): Promise<void> {
  const s = session.value;
  if (!s) return;
  const c = code.value.trim();
  if (!c) return;
  busy.value = true;
  error.value = null;
  try {
    const view = await api.submitPluginLoginCode(props.pluginId, s.sessionId, c);
    session.value = view;
    /**
     * 即使返回 success 也要再核一次状态机：
     * 服务端在终态后重复提交会返回**既有视图**（防把成功覆盖成失败），
     * 所以这里不能凭"提交成功"就宣布登录成功。
     */
    if (view.state === 'success') {
      stopPolling();
      toast(`已登录 ${view.accountId ?? provider.value}`, 'ok');
      emit('changed');
      await load();
    } else if (view.state === 'failed') {
      stopPolling();
    } else if (!poller) {
      startPolling(view.sessionId);
    }
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

async function logout(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    /**
     * 必须带上 slot：不带的话服务端按"清该通道全部账号"处理，
     * 多账号下会变成"登出 A → B、C 一起掉线"。
     */
    await api.logoutPlugin(props.pluginId, provider.value, targetSlot.value);
    session.value = null;
    code.value = '';
    stopPolling();
    toast(`已登出 ${props.accountName || provider.value}`, 'ok');
    emit('changed');
    await load();
  } catch (e) {
    error.value = errText(e);
  } finally {
    busy.value = false;
  }
}

function close(): void {
  stopPolling();
  emit('close');
}

onUnmounted(stopPolling);

/** 状态文案：让使用者知道"现在到底在等什么" */
const stateText = computed(() => {
  const s = session.value;
  if (!s) return '';
  switch (s.state) {
    case 'awaiting_input': return '已发送，等待你输入验证码';
    case 'pending': return s.url ? '等待你在浏览器中完成授权' : '正在与上游交换凭据';
    case 'success': return `登录成功${s.accountId ? `：${s.accountId}` : ''}`;
    case 'failed': return '登录失败';
    case 'expired': return '会话已过期';
    default: return '';
  }
});
</script>

<template>
  <div class="login-overlay" @click.self="close">
    <aside class="login-drawer" role="dialog" aria-modal="true" aria-label="插件登录">
      <header class="login-drawer__head">
        <div>
          <h2 class="login-drawer__title">登录 {{ pluginName }}</h2>
          <p class="login-drawer__sub">
            运行时插件 · 凭据只存在服务端，页面只显示摘要
            <template v-if="accountName"> · 账号：{{ accountName }}</template>
          </p>
        </div>
        <AppButton variant="ghost" @click="close">关闭</AppButton>
      </header>

      <div class="login-drawer__body">
        <div v-if="loading && !state" class="hint">正在读取登录方式…</div>
        <div v-else-if="error" class="err" role="alert">{{ error }}</div>

        <template v-if="state">
          <!-- 插件代码没加载成功：说清原因，而不是给个灰按钮 -->
          <div v-if="!state.loaded" class="warn-box">
            <p><strong>插件代码未加载</strong>，无法登录。</p>
            <p class="mono reason">{{ state.loadError ?? '未启用或加载失败' }}</p>
            <p class="card__hint">
              需要先在列表里启用（并确认执行第三方代码），必要时重启服务。
            </p>
          </div>

          <template v-else>
            <!-- provider 选择：一个插件包可能有国内/国际两套登录 -->
            <div v-if="state.methods.length > 1" class="field">
              <label class="field__label" for="plugin-provider">登录通道</label>
              <AppSelect
                id="plugin-provider"
                v-model="provider"
                :disabled="boundProviderValid"
                aria-label="选择登录通道"
                :options="providerOptions"
              />
              <!-- 账号已绑定通道时锁定：换通道会让凭据与账户行指向不同的 provider -->
              <p v-if="boundProviderValid" class="card__hint">
                该账号绑定了 {{ initialProvider }} 通道，不能在这里切换；如需其它通道请新增账号。
              </p>
              <!--
                绑定的名字在本插件里不存在（多是清单被改名）：
                此时**必须**允许切换，否则凭据会写到账户读不到的名字下。
              -->
              <p v-else-if="initialProvider" class="hint hint--warn">
                该账号绑定的通道 <span class="mono">{{ initialProvider }}</span> 不在本插件的登录方式里
                （多半是插件清单的 provider 名改过）。已为你选中实际可用的通道，
                登录后服务端会把账户对齐到它。
              </p>
            </div>

            <!-- 凭据状态 -->
            <div class="cred">
              <span :class="['tag', loggedIn ? 'tag--ok' : 'tag--off']">
                {{ loggedIn ? '已登录' : '未登录' }}
              </span>
              <span v-if="credentialOf(provider)?.accountId" class="mono muted">
                {{ credentialOf(provider)?.accountId }}
              </span>
              <span
                v-if="credentialOf(provider)?.expired && !credentialOf(provider)?.canAutoRefresh"
                class="mono bad"
              >已过期 · 需重新登录</span>
              <span
                v-else-if="credentialOf(provider)?.expired"
                class="mono muted"
              >自动续期 · 后台进行中</span>
              <AppButton
                v-if="loggedIn"
                variant="danger"
                :disabled="busy"
                @click="logout"
              >登出</AppButton>
            </div>

            <p v-if="state.methods.length === 0" class="card__hint">
              该插件没有声明任何 provider。
            </p>

            <!-- 登录方式 -->
            <template v-if="methods.length > 0">
              <div v-if="methods.length > 1" class="field">
                <label class="field__label" for="plugin-method">登录方式</label>
                <AppSelect
                  id="plugin-method"
                  :model-value="String(methodIndex)"
                  aria-label="选择登录方式"
                  :options="methodOptions"
                  @update:model-value="methodIndex = Number($event)"
                />
              </div>
              <p v-else class="method">{{ methods[0]?.label }}</p>

              <!-- prompts 原样渲染：字段形状由插件决定 -->
              <div
                v-for="p in currentMethod?.prompts ?? []"
                :key="p.key ?? p.message"
                class="field"
              >
                <label class="field__label" :for="`prompt-${p.key}`">
                  {{ p.message ?? p.key }}
                </label>
                <AppSelect
                  v-if="p.type === 'select'"
                  :id="`prompt-${p.key}`"
                  v-model="inputs[p.key ?? '']"
                  placeholder="请选择"
                  :aria-label="p.message ?? p.key"
                  :options="(p.options ?? []).map((o) => ({ value: o.value, label: o.label }))"
                />
                <input
                  v-else
                  :id="`prompt-${p.key}`"
                  v-model="inputs[p.key ?? '']"
                  class="input"
                  :type="p.type === 'password' ? 'password' : 'text'"
                  :placeholder="p.placeholder ?? ''"
                  autocomplete="off"
                />
              </div>

              <AppButton
                v-if="!session || isTerminal(session)"
                variant="primary"
                :disabled="!canStart"
                :loading="busy"
                @click="startLogin"
              >
                {{ loggedIn ? '重新登录' : '开始登录' }}
              </AppButton>
            </template>

            <!-- 会话进行中 -->
            <div v-if="session" class="session">
              <p :class="['session__state', `is-${session.state}`]">{{ stateText }}</p>

              <!-- 插件给的指示（"验证码已发送到 138****8000"），原文照登 -->
              <p v-if="session.instructions" class="session__hint">{{ session.instructions }}</p>

              <!-- 浏览器 OAuth：必须由用户点开，不能自动跳（会丢焦点） -->
              <p v-if="session.url" class="session__url">
                <a :href="session.url" target="_blank" rel="noopener noreferrer">在浏览器中打开授权页面</a>
              </p>

              <!-- 验证码输入 -->
              <div v-if="session.state === 'awaiting_input'" class="code-row">
                <input
                  v-model="code"
                  class="input"
                  type="text"
                  inputmode="numeric"
                  placeholder="验证码"
                  autocomplete="one-time-code"
                  @keyup.enter="submitCode"
                />
                <AppButton variant="primary" :disabled="!code.trim()" :loading="busy" @click="submitCode">
                  提交
                </AppButton>
              </div>

              <p v-if="session.error" class="session__err">{{ session.error }}</p>

              <p v-if="session.state === 'pending' || session.state === 'awaiting_input'" class="card__hint">
                正在等待完成…窗口在 {{ Math.round(session.ttlMs / 60000) }} 分钟后失效。
              </p>
            </div>
          </template>
        </template>
      </div>

      <footer class="login-drawer__foot">
        <AppButton variant="ghost" @click="load">重新读取状态</AppButton>
        <AppButton variant="ghost" @click="close">完成</AppButton>
      </footer>
    </aside>
  </div>
</template>

<style scoped>
/*
 * 独立类名，不用裸 `.overlay` / `.drawer`。
 *
 * ── 为什么（"点登录没反应"的根因之一）──
 * 这个组件被 `.acct-overlay` 内部挂载过，而父组件的 scoped 样式里
 * 也有一条 `.drawer { position: fixed; top:0; right:0; bottom:0; width:620px }`。
 * scoped 的作用域是"父组件的模板"，而已挂载的子组件根元素同样带父组件的
 * `data-v-*` 标记 —— 于是同一份规则同时命中两边，宽度与层级互相污染。
 * 换独立类名让两组规则彻底分开，不必依赖注入顺序。
 */
.login-overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 0.6); z-index: 150; }
.login-drawer {
  position: fixed; top: 0; right: 0; bottom: 0; width: min(560px, 100%);
  background: var(--card); border-left: 1px solid var(--border-light);
  display: flex; flex-direction: column;
}
.login-drawer__head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-5);
  padding: var(--s-6); border-bottom: 1px solid var(--border);
}
.login-drawer__title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); }
.login-drawer__sub { font-size: var(--t-sm); color: var(--fg-4); margin-top: var(--s-2); }
.login-drawer__body { flex: 1; overflow-y: auto; padding: var(--s-6); }
.login-drawer__foot {
  display: flex; justify-content: flex-end; gap: var(--s-4);
  padding: var(--s-6); border-top: 1px solid var(--border);
}

.hint { font-size: var(--t-sm); color: var(--fg-4); }
.hint--warn { color: var(--warn); }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.7; margin-top: var(--s-3); }
.mono { font-family: var(--font); font-size: var(--t-sm); }
.muted { color: var(--fg-4); }
.bad { color: var(--bad); }

.field { display: flex; flex-direction: column; gap: var(--s-3); margin-bottom: var(--s-5); }
.field__label { font-size: var(--t-sm); color: var(--fg-3); }

.method { font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-5); }

.cred {
  display: flex; align-items: center; gap: var(--s-4);
  padding: var(--s-4); margin-bottom: var(--s-5);
  background: var(--elevated); border: 1px solid var(--border); border-radius: var(--r-md);
}
.tag {
  font-size: var(--t-2xs); padding: 2px var(--s-3); border-radius: var(--r-sm);
  border: 1px solid var(--border-light); white-space: nowrap;
}
.tag--ok { color: var(--ok); border-color: var(--ok); }
.tag--off { color: var(--fg-4); }

.warn-box {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--warn); border-radius: var(--r-md);
  font-size: var(--t-sm); color: var(--fg-2); line-height: 1.7;
}
.warn-box strong { color: var(--warn); }
.reason { margin-top: var(--s-3); color: var(--fg-3); word-break: break-all; }

.session {
  margin-top: var(--s-5); padding: var(--s-5);
  background: var(--elevated); border: 1px solid var(--border); border-radius: var(--r-md);
}
.session__state { font-size: var(--t-sm); color: var(--fg-2); }
.session__state.is-success { color: var(--ok); }
.session__state.is-failed, .session__state.is-expired { color: var(--bad); }
.session__hint { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-3); line-height: 1.7; }
.session__url { margin-top: var(--s-3); font-size: var(--t-sm); }
.session__url a { color: var(--neon); text-decoration: underline; word-break: break-all; }
.session__err { font-size: var(--t-sm); color: var(--bad); margin-top: var(--s-3); line-height: 1.7; }

.code-row { display: flex; gap: var(--s-4); margin-top: var(--s-4); }
.code-row .input { flex: 1; }

.err {
  padding: var(--s-5); margin-bottom: var(--s-5);
  border: 1px solid var(--bad); border-radius: var(--r-lg);
  color: var(--bad); font-size: var(--t-sm); line-height: 1.7;
}
</style>
