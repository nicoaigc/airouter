<script setup lang="ts">
/**
 * 智能路由（对应原型 P5）。
 *
 * 交互决定：**候选排序用按钮上移/下移，不做拖拽**。
 * 原型是拖拽，但拖拽在这个场景有三个实际问题：
 *  1. 键盘不可用（WCAG 要求所有功能可键盘完成）
 *  2. 触控板上拖拽精度差，容易误放到相邻位置
 *  3. 实现拖拽要么引库、要么写一堆 pointer 事件，代价大于收益
 * 上移/下移按钮配合"整租重排"接口，一次点击一个原子请求，
 * 键盘可用，且顺序变化立刻可见。
 */
import { onMounted, ref, computed } from 'vue';
import { api, ApiError, type AliasRow, type BindingView, type AccountRow } from '../api/client';
import { confirm, toast } from '../state/ui';
import AppButton from '../components/AppButton.vue';

const aliases = ref<AliasRow[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const selected = ref<string | null>(null);
const bindings = ref<BindingView[]>([]);
const bindingsLoading = ref(false);
const bindingsError = ref<string | null>(null);

const accounts = ref<AccountRow[]>([]);

/* 新建别名 */
const aliasFormOpen = ref(false);
const aliasName = ref('');
const aliasSaving = ref(false);
const aliasError = ref<string | null>(null);

/* 新建绑定 */
const bindFormOpen = ref(false);
const bindAccountPk = ref('');
const bindModel = ref('');
const bindSaving = ref(false);
const bindError = ref<string | null>(null);

async function loadAliases(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    aliases.value = await api.listAliases();
    if (!selected.value && aliases.value.length > 0) {
      await select(aliases.value[0]!.alias);
    }
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

async function loadAccounts(): Promise<void> {
  try {
    accounts.value = await api.listSuppliers();
  } catch {
    // 账户列表拉不到只影响"新建绑定"的下拉，不阻断主流程
    accounts.value = [];
  }
}

onMounted(async () => {
  await Promise.all([loadAliases(), loadAccounts()]);
});

async function select(alias: string): Promise<void> {
  selected.value = alias;
  bindingsLoading.value = true;
  bindingsError.value = null;
  try {
    bindings.value = await api.listBindings(alias);
  } catch (e) {
    bindingsError.value = e instanceof ApiError ? e.display : String(e);
    bindings.value = [];
  } finally {
    bindingsLoading.value = false;
  }
}

async function createAlias(): Promise<void> {
  aliasError.value = null;
  if (!aliasName.value.trim()) {
    aliasError.value = '别名不能为空';
    return;
  }
  aliasSaving.value = true;
  try {
    await api.createAlias({ alias: aliasName.value.trim() });
    toast('别名已创建', 'ok');
    aliasFormOpen.value = false;
    aliasName.value = '';
    await loadAliases();
    await select(aliasName.value || aliases.value[aliases.value.length - 1]!.alias);
  } catch (e) {
    aliasError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    aliasSaving.value = false;
  }
}

async function removeAlias(a: AliasRow): Promise<void> {
  const ok = await confirm({
    title: `删除别名「${a.alias}」？`,
    detail: a.bindingCount > 0
      ? `该别名下有 ${a.bindingCount} 个候选绑定，会一并删除。使用这个模型名的客户端将立即收到 404。`
      : '该别名下没有绑定。删除后使用这个模型名的客户端将立即收到 404。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    const r = await api.deleteAlias(a.alias);
    toast(r.removedBindings > 0 ? `已删除，移除 ${r.removedBindings} 个绑定` : '已删除', 'ok');
    if (selected.value === a.alias) selected.value = null;
    await loadAliases();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

function openBindForm(): void {
  bindAccountPk.value = accounts.value.find((a) => a.status === 'active')?.accountPk ?? '';
  bindModel.value = '';
  bindError.value = null;
  bindFormOpen.value = true;
}

async function addBinding(): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  bindError.value = null;
  if (!bindAccountPk.value) {
    bindError.value = '请选择一个账户';
    return;
  }
  if (!bindModel.value.trim()) {
    bindError.value = '请填真实模型名';
    return;
  }
  bindSaving.value = true;
  try {
    await api.addBinding(alias, {
      accountPk: bindAccountPk.value,
      realModel: bindModel.value.trim(),
    });
    toast('已添加候选', 'ok');
    bindFormOpen.value = false;
    await select(alias);
    await loadAliases();
  } catch (e) {
    bindError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    bindSaving.value = false;
  }
}

/**
 * 上移 / 下移：把整个顺序数组发给后端，一次请求完成重排。
 *
 * 不做"改单个 priority"的请求，因为那会在并发或中途失败时留下
 * 半新半旧的 priority，表现成"顺序时对时错"。
 */
async function move(index: number, direction: -1 | 1): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  const target = index + direction;
  if (target < 0 || target >= bindings.value.length) return;

  const order = bindings.value.map((b) => b.bindingPk);
  const a = order[index]!;
  const b = order[target]!;
  order[index] = b;
  order[target] = a;

  // 乐观更新：先改本地，再发请求。失败则回滚。
  const snapshot = [...bindings.value];
  const reordered = order.map((pk) => bindings.value.find((x) => x.bindingPk === pk)!);
  bindings.value = reordered.map((x, i) => ({ ...x, priority: (i + 1) * 10 }));

  try {
    bindings.value = await api.reorderBindings(alias, order);
  } catch (e) {
    bindings.value = snapshot;
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

async function removeBinding(b: BindingView): Promise<void> {
  const alias = selected.value;
  if (!alias) return;
  const isLast = bindings.value.length === 1;
  const ok = await confirm({
    title: `移除候选「${b.accountName} / ${b.realModel}」？`,
    detail: isLast
      ? '这是该别名最后一个候选。移除后，请求该模型名会直接返回 404 —— 不会自动切到别处。'
      : '移除后该候选不再参与选路，请求会自动落到剩余候选的第一个。',
    confirmText: '移除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteBinding(b.bindingPk);
    toast('已移除', 'ok');
    await select(alias);
    await loadAliases();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

const activeAlias = computed(() => aliases.value.find((a) => a.alias === selected.value) ?? null);
const activeAccountCount = computed(() => accounts.value.filter((a) => a.status === 'active').length);
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">智能路由</h1>
        <p class="page-sub">
          模型别名 → 候选列表。请求按顺序尝试，前一个失败才走下一个。
        </p>
      </div>
      <AppButton variant="primary" @click="aliasFormOpen = true; aliasName = ''; aliasError = null">
        新建别名
      </AppButton>
    </header>

    <div class="split">
      <!-- 别名列 -->
      <aside class="panel panel--left">
        <p class="panel__label">模型别名</p>
        <p v-if="error" class="form-error" role="alert">{{ error }}</p>
        <p v-else-if="loading" class="hint">加载中…</p>
        <p v-else-if="aliases.length === 0" class="hint">
          还没有别名。别名是客户端请求时填的 <code>model</code> 值。
        </p>
        <ul v-else class="alias-list">
          <li v-for="a in aliases" :key="a.alias">
            <button
              :class="['alias-item', { 'is-active': selected === a.alias }]"
              @click="select(a.alias)"
            >
              <span class="alias-item__name">{{ a.alias }}</span>
              <span class="alias-item__count">{{ a.bindingCount }}</span>
            </button>
            <AppButton variant="subtle" class="alias-item__del danger-text" @click="removeAlias(a)">
              删除
            </AppButton>
          </li>
        </ul>
      </aside>

      <!-- 候选区 -->
      <div class="panel panel--right">
        <template v-if="selected">
          <div class="panel__head">
            <div>
              <h2 class="panel__title">{{ selected }}</h2>
              <p class="panel__sub">
                {{ bindings.length }} 个候选
                <span v-if="activeAlias?.status !== 'active'" class="badge badge--off">别名已停用</span>
              </p>
            </div>
            <AppButton variant="primary" @click="openBindForm">添加候选</AppButton>
          </div>

          <p v-if="bindingsError" class="form-error" role="alert">{{ bindingsError }}</p>
          <p v-else-if="bindingsLoading" class="hint">加载中…</p>

          <div v-else-if="bindings.length === 0" class="empty">
            <p class="empty__title">这个别名还没有候选</p>
            <p class="empty__hint">
              请求 <code>{{ selected }}</code> 会返回 404。点「添加候选」把账户和真实模型名绑上来。
            </p>
          </div>

          <ol v-else class="bind-list">
            <li v-for="(b, i) in bindings" :key="b.bindingPk" class="bind-item">
              <span class="bind-item__rank">{{ i + 1 }}</span>
              <div class="bind-item__main">
                <p class="bind-item__account">{{ b.accountName }}</p>
                <p class="bind-item__model mono">{{ b.realModel }}</p>
              </div>
              <span :class="['badge', b.status === 'active' ? 'badge--ok' : 'badge--off']">
                {{ b.status === 'active' ? '启用' : '停用' }}
              </span>
              <div class="bind-item__actions">
                <AppButton
                  variant="subtle"
                  :disabled="i === 0"
                  aria-label="上移一位"
                  title="上移一位"
                  @click="move(i, -1)"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                    <polyline points="18 15 12 9 6 15" />
                  </svg>
                </AppButton>
                <AppButton
                  variant="subtle"
                  :disabled="i === bindings.length - 1"
                  aria-label="下移一位"
                  title="下移一位"
                  @click="move(i, 1)"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
                    <polyline points="6 9 12 15 18 9" />
                  </svg>
                </AppButton>
                <AppButton variant="subtle" class="danger-text" @click="removeBinding(b)">移除</AppButton>
              </div>
            </li>
          </ol>
        </template>

        <div v-else class="empty">
          <p class="empty__title">从左边选一个别名</p>
          <p class="empty__hint">或者先新建一个别名。</p>
        </div>
      </div>
    </div>

    <!-- 新建别名 -->
    <div v-if="aliasFormOpen" class="overlay" @click.self="aliasFormOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="新建别名">
        <h2 class="dialog__title">新建别名</h2>
        <label class="field">
          <span class="field__label">别名（客户端请求时填的 model 值）</span>
          <input v-model="aliasName" class="input" placeholder="如 claude-sonnet" @keyup.enter="createAlias" />
        </label>
        <p v-if="aliasError" class="form-error" role="alert">{{ aliasError }}</p>
        <div class="dialog__actions">
          <AppButton variant="ghost" @click="aliasFormOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="aliasSaving" @click="createAlias">创建</AppButton>
        </div>
      </div>
    </div>

    <!-- 添加候选 -->
    <div v-if="bindFormOpen" class="overlay" @click.self="bindFormOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="添加候选">
        <h2 class="dialog__title">添加候选到「{{ selected }}」</h2>

        <label class="field">
          <span class="field__label">账户</span>
          <select v-model="bindAccountPk" class="input">
            <option value="" disabled>选择账户</option>
            <option v-for="a in accounts.filter((x) => x.status === 'active')" :key="a.accountPk" :value="a.accountPk">
              {{ a.name }}（{{ a.keyCount }} Key）
            </option>
          </select>
          <span v-if="activeAccountCount === 0" class="field__hint field__hint--warn">
            没有启用中的账户。先去「供应商」页建一个并加 Key。
          </span>
        </label>

        <label class="field">
          <span class="field__label">真实模型名</span>
          <input v-model="bindModel" class="input" placeholder="如 claude-sonnet-4-20250514" />
          <span class="field__hint">这是发给上游的 model 值，不是别名</span>
        </label>

        <p v-if="bindError" class="form-error" role="alert">{{ bindError }}</p>

        <div class="dialog__actions">
          <AppButton variant="ghost" @click="bindFormOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="bindSaving" @click="addBinding">添加</AppButton>
        </div>
      </div>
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

.split { display: grid; grid-template-columns: 260px 1fr; gap: var(--s-6); align-items: start; }

.panel {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--card);
  padding: var(--s-6);
  min-height: 320px;
}
.panel__label {
  font-size: var(--t-2xs);
  letter-spacing: 0.1em;
  color: var(--fg-4);
  margin-bottom: var(--s-5);
}
.panel__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--s-4);
  margin-bottom: var(--s-6);
}
.panel__title { font-size: var(--t-lg); font-weight: 600; }
.panel__sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-1); }

.alias-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-2); }
.alias-list li { display: flex; align-items: center; gap: var(--s-2); }

.alias-item {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--s-3);
  padding: var(--s-3) var(--s-4);
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  font-size: var(--t-sm);
  cursor: pointer;
  text-align: left;
  min-width: 0;
}
.alias-item:hover { background: var(--elevated); color: var(--fg); }
.alias-item.is-active {
  background: color-mix(in srgb, var(--neon) 10%, transparent);
  border-color: color-mix(in srgb, var(--neon) 30%, transparent);
  color: var(--neon);
}
.alias-item:focus-visible { outline: 2px solid var(--neon); outline-offset: -2px; }
.alias-item__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alias-item__count { font-size: var(--t-xs); color: var(--fg-4); flex-shrink: 0; }
.alias-item__del { flex-shrink: 0; }

.bind-list { list-style: none; display: flex; flex-direction: column; gap: var(--s-3); }

.bind-item {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  padding: var(--s-4);
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--elevated);
}

.bind-item__rank {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  border-radius: var(--r-xs);
  background: var(--raised);
  font-size: var(--t-xs);
  color: var(--fg-2);
}

.bind-item__main { flex: 1; min-width: 0; }
.bind-item__account { font-size: var(--t-md); color: var(--fg); }
.bind-item__model { font-size: var(--t-xs); color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; }

.bind-item__actions { display: flex; gap: var(--s-1); }

.badge {
  display: inline-block;
  padding: 1px var(--s-3);
  border-radius: var(--r-xs);
  font-size: var(--t-xs);
  border: 1px solid transparent;
  flex-shrink: 0;
}
.badge--ok {
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 35%, transparent);
  background: color-mix(in srgb, var(--ok) 10%, transparent);
}
.badge--off { color: var(--fg-3); border-color: var(--border-light); }

.mono { font-family: var(--font); }

.empty { padding: var(--s-9) var(--s-6); text-align: center; }
.empty__title { font-size: var(--t-md); color: var(--fg-2); margin-bottom: var(--s-3); }
.empty__hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

.hint { font-size: var(--t-sm); color: var(--fg-4); line-height: 1.6; }

.overlay {
  position: fixed;
  inset: 0;
  background: rgb(0 0 0 / 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 150;
  padding: var(--s-8);
}
.dialog {
  width: 100%;
  max-width: 480px;
  background: var(--card);
  border: 1px solid var(--border-light);
  border-radius: var(--r-xl);
  padding: var(--s-8);
}
.dialog__title { font-size: var(--t-lg); font-weight: 600; margin-bottom: var(--s-6); }
.dialog__actions { display: flex; justify-content: flex-end; gap: var(--s-4); margin-top: var(--s-8); }

.field { display: block; margin-bottom: var(--s-5); }
.field__label { display: block; font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-3); }
.field__hint { display: block; font-size: var(--t-xs); color: var(--fg-4); margin-top: var(--s-2); }
.field__hint--warn { color: var(--warn); }

.input {
  width: 100%;
  height: 34px;
  padding: 0 var(--s-4);
  border-radius: var(--r-md);
  border: 1px solid var(--border-light);
  background: var(--elevated);
  color: var(--fg);
  font-family: inherit;
  font-size: var(--t-sm);
}
.input:focus-visible { outline: 2px solid var(--neon); outline-offset: -1px; }

.form-error {
  font-size: var(--t-sm);
  color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-top: var(--s-4);
}

.danger-text { color: var(--bad); }
</style>
