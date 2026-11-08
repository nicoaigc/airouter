<script setup lang="ts">
/**
 * 客户端 Key（对应原型 P8）。
 *
 * 本页最重要的一条交互约束：**明文只在创建后显示一次，且必须显式确认**。
 * 具体做法：
 *  - 创建成功后弹出展示区，明文可复制
 *  - 用户必须点「我已保存」才能关闭（点遮罩不关闭）
 *  - 关闭后列表里再也拿不到明文，页面没有任何"再显示一次"的入口
 *
 * 为什么不允许点遮罩关闭：明文一旦丢失只能重新创建，
 * 而使用者会习惯性点空白处关弹窗。这个限制是刻意的摩擦。
 */
import { onMounted, ref } from 'vue';
import { api, ApiError, type ClientKeyView } from '../api/client';
import { confirm, toast } from '../state/ui';
import AppButton from '../components/AppButton.vue';
import DataTable, { type Column } from '../components/DataTable.vue';

const rows = ref<ClientKeyView[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);

const formOpen = ref(false);
const name = ref('');
const scopes = ref('');
const saving = ref(false);
const formError = ref<string | null>(null);

/** 创建成功后的一次性明文展示 */
const createdSecret = ref<string | null>(null);
const copied = ref(false);

const columns: Column[] = [
  { key: 'name', label: '名称', width: '1.5fr' },
  { key: 'scopes', label: '作用域', width: '1.2fr' },
  { key: 'status', label: '状态', width: '90px' },
  { key: 'actions', label: '操作', width: '160px', align: 'right' },
];

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    rows.value = await api.listClientKeys();
  } catch (e) {
    error.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    loading.value = false;
  }
}

onMounted(load);

function openCreate(): void {
  name.value = '';
  scopes.value = '';
  formError.value = null;
  formOpen.value = true;
}

async function submit(): Promise<void> {
  formError.value = null;
  if (!name.value.trim()) {
    formError.value = '名称不能为空';
    return;
  }
  saving.value = true;
  try {
    const scopeList = scopes.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const created = await api.createClientKey({
      name: name.value.trim(),
      ...(scopeList.length > 0 ? { scopes: scopeList } : {}),
    });
    formOpen.value = false;
    // 明文进一次性展示区，不进 toast（toast 会自动消失，明文不该那样丢）
    createdSecret.value = created.secret;
    copied.value = false;
    await load();
  } catch (e) {
    formError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    saving.value = false;
  }
}

async function copySecret(): Promise<void> {
  if (!createdSecret.value) return;
  try {
    await navigator.clipboard.writeText(createdSecret.value);
    copied.value = true;
  } catch {
    /**
     * 剪贴板 API 在非安全上下文（http 非 localhost）会失败。
     * 这里不静默失败 —— 提示用户手动选中复制。
     */
    toast('浏览器拒绝了剪贴板访问，请手动选中复制', 'bad');
  }
}

function closeSecret(): void {
  createdSecret.value = null;
  copied.value = false;
}

async function toggle(row: ClientKeyView): Promise<void> {
  try {
    await (row.status === 'active' ? api.disableClientKey(row.clientKeyPk) : api.enableClientKey(row.clientKeyPk));
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}

async function remove(row: ClientKeyView): Promise<void> {
  const ok = await confirm({
    title: `删除「${row.name}」？`,
    detail: '使用这把 Key 的客户端会立即收到 401。若只是暂时不用，建议「停用」而不是删除 —— 停用可以随时恢复。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deleteClientKey(row.clientKeyPk);
    toast('已删除', 'ok');
    await load();
  } catch (e) {
    toast(e instanceof ApiError ? e.display : String(e), 'bad');
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">API Keys</h1>
        <p class="page-sub">
          客户端调用网关时用的 Key。服务端只存哈希，明文只在创建时显示一次。
        </p>
      </div>
      <AppButton variant="primary" @click="openCreate">新建 Key</AppButton>
    </header>

    <DataTable
      :columns="columns"
      :rows="rows"
      row-key="clientKeyPk"
      :loading="loading"
      :error="error"
      empty-text="还没有客户端 Key"
      empty-hint="新建一把，然后在客户端的 Authorization 头里用 Bearer <key>。"
      @retry="load"
    >
      <template #scopes="{ row }">
        <span v-if="(row as unknown as ClientKeyView).scopes.length === 0" class="muted">全部</span>
        <span v-else class="mono">{{ (row as unknown as ClientKeyView).scopes.join(', ') }}</span>
      </template>

      <template #status="{ row }">
        <span :class="['badge', (row as unknown as ClientKeyView).status === 'active' ? 'badge--ok' : 'badge--off']">
          {{ (row as unknown as ClientKeyView).status === 'active' ? '启用' : '停用' }}
        </span>
      </template>

      <template #actions="{ row }">
        <div class="row-actions">
          <AppButton variant="subtle" @click="toggle(row as unknown as ClientKeyView)">
            {{ (row as unknown as ClientKeyView).status === 'active' ? '停用' : '启用' }}
          </AppButton>
          <AppButton variant="subtle" class="danger-text" @click="remove(row as unknown as ClientKeyView)">删除</AppButton>
        </div>
      </template>
    </DataTable>

    <!-- 新建 -->
    <div v-if="formOpen" class="overlay" @click.self="formOpen = false">
      <div class="dialog" role="dialog" aria-modal="true" aria-label="新建客户端 Key">
        <h2 class="dialog__title">新建客户端 Key</h2>

        <label class="field">
          <span class="field__label">名称</span>
          <input v-model="name" class="input" placeholder="如 claude-code" @keyup.enter="submit" />
          <span class="field__hint">只用于你辨认，不影响鉴权</span>
        </label>

        <label class="field">
          <span class="field__label">作用域（可选，逗号分隔）</span>
          <input v-model="scopes" class="input" placeholder="留空表示全部" />
        </label>

        <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>

        <div class="dialog__actions">
          <AppButton variant="ghost" @click="formOpen = false">取消</AppButton>
          <AppButton variant="primary" :loading="saving" @click="submit">创建</AppButton>
        </div>
      </div>
    </div>

    <!-- 一次性明文展示：点遮罩不关闭 -->
    <div v-if="createdSecret" class="overlay">
      <div class="dialog" role="alertdialog" aria-modal="true" aria-label="新 Key 已创建">
        <h2 class="dialog__title">Key 已创建</h2>
        <p class="warn-box">
          这是唯一一次显示明文。关闭后无法再查看，只能重新创建。
        </p>
        <div class="secret-box">
          <code class="secret-box__text">{{ createdSecret }}</code>
        </div>
        <div class="dialog__actions">
          <AppButton variant="ghost" @click="copySecret">
            {{ copied ? '已复制' : '复制' }}
          </AppButton>
          <AppButton variant="primary" @click="closeSecret">我已保存</AppButton>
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
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 560px; }

.badge {
  display: inline-block;
  padding: 1px var(--s-3);
  border-radius: var(--r-xs);
  font-size: var(--t-xs);
  border: 1px solid transparent;
}
.badge--ok {
  color: var(--ok);
  border-color: color-mix(in srgb, var(--ok) 35%, transparent);
  background: color-mix(in srgb, var(--ok) 10%, transparent);
}
.badge--off { color: var(--fg-3); border-color: var(--border-light); }

.mono { font-family: var(--font); font-size: var(--t-sm); color: var(--fg-2); }
.muted { color: var(--fg-4); font-size: var(--t-sm); }
.row-actions { display: flex; gap: var(--s-1); justify-content: flex-end; }
.danger-text { color: var(--bad); }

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
  max-width: 520px;
  background: var(--card);
  border: 1px solid var(--border-light);
  border-radius: var(--r-xl);
  padding: var(--s-8);
}
.dialog__title { font-size: var(--t-lg); font-weight: 600; margin-bottom: var(--s-5); }
.dialog__actions { display: flex; justify-content: flex-end; gap: var(--s-4); margin-top: var(--s-8); }

.field { display: block; margin-bottom: var(--s-5); }
.field__label { display: block; font-size: var(--t-sm); color: var(--fg-2); margin-bottom: var(--s-3); }
.field__hint { display: block; font-size: var(--t-xs); color: var(--fg-4); margin-top: var(--s-2); }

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

.warn-box {
  font-size: var(--t-sm);
  color: var(--warn);
  background: color-mix(in srgb, var(--warn) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--warn) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-bottom: var(--s-5);
  line-height: 1.6;
}

.secret-box {
  background: var(--elevated);
  border: 1px solid var(--border-light);
  border-radius: var(--r-md);
  padding: var(--s-5);
  word-break: break-all;
}
.secret-box__text { font-family: var(--font); font-size: var(--t-sm); color: var(--neon); }

.form-error {
  font-size: var(--t-sm);
  color: var(--bad);
  background: color-mix(in srgb, var(--bad) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  border-radius: var(--r-md);
  padding: var(--s-4);
  margin-top: var(--s-4);
}
</style>
