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
import { onMounted, ref, computed } from 'vue';
import {
  api, ApiError,
  type PluginAccountView, type PluginSummary,
} from '../api/client';
import AppButton from './AppButton.vue';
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

const providers = computed(() => props.plugin.providers ?? []);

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
  if (a.expired === true) return '凭据已过期';
  return a.loggedIn ? '已登录' : '待登录';
}

/** 关登录抽屉时重新拉一次：登录/登出都可能已经改了这个账号的凭据 */
function closeLogin(): void {
  loginTarget.value = null;
  void load();
}
</script>

<template>
  <div class="overlay" @click.self="emit('close')">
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
            还没有账号。账号是登录的容器 —— 先创建一个账号，再对它发起登录。
            启用插件时会自动创建默认账号；也可以在这里新增一个用别的订阅号登录。
          </p>
          <p class="card__hint">
            没有账号时没有任何可登录的对象，也就不会产生凭据。
          </p>
        </div>

        <div v-for="a in accounts" :key="a.accountPk" class="acct">
          <div class="acct__top">
            <strong class="acct__name">{{ a.name }}</strong>
            <span :class="['tag', a.loggedIn && a.status === 'active' ? 'tag--ok' : 'tag--off']">
              {{ stateText(a) }}
            </span>
          </div>
          <p class="acct__meta mono">
            {{ a.provider ?? '—' }} · {{ a.slot }}
            <template v-if="a.accountId"> · {{ a.accountId }}</template>
            <template v-if="a.expired === true"> · 已过期</template>
          </p>
          <div class="acct__ops">
            <!--
              登录是本行账号的**主操作**：待登录时给实心按钮，已登录时降为「重新登录」。
              这样"要登录的是哪个账号"永远不需要猜。
            -->
            <AppButton
              :variant="a.loggedIn ? 'subtle' : 'primary'"
              :disabled="busy"
              @click="loginTarget = a"
            >{{ a.loggedIn ? '重新登录' : '登录这个账号' }}</AppButton>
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
              <select
                v-if="providers.length > 1"
                id="acct-provider"
                v-model="newProvider"
                class="input"
              >
                <option v-for="p in providers" :key="p" :value="p">{{ p }}</option>
              </select>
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
  </div>
</template>

<style scoped>
.overlay { position: fixed; inset: 0; background: rgb(0 0 0 / 45%); z-index: 40; }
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
.input {
  background: var(--bg); color: var(--fg); border: 1px solid var(--border);
  border-radius: var(--r-md); padding: var(--s-3); font-size: var(--t-sm);
}
.input:focus-visible { outline: 2px solid var(--neon); outline-offset: 1px; }
</style>
