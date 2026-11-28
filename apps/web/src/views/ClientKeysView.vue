<script setup lang="ts">
/**
 * 客户端 Key（对应原型 P8）。
 *
 * ── 明文直接显示在列表里（D-61，推翻了原设计）──
 * 原设计是"明文只在创建后显示一次"，理由写在当时的注释里：
 * "禁止点遮罩关闭是刻意的摩擦"。实际用起来那个摩擦只在惩罚使用者 ——
 * 换一个客户端（Claude Code / Cursor / 脚本）就得重新创建并把旧的作废，
 * 而真实需求只是"再看一眼"。
 *
 * 更关键的是那个理由在本应用里不成立：单人本机，能读这个库的进程
 * 同样能读 `.env` 里的上游 Key，而后者一直就是明文（D-17 已裁定）。
 * 所以现在库里同时存哈希（继续用于鉴权）与明文（用于展示）。
 *
 * 仍然**不做**的事：明文不进日志、不进留痕、不进导出包 ——
 * 那几处会被长期保存与传播，与"页面上看一眼"不是一回事。
 *
 * ── 历史 Key 怎么办 ──
 * 迁移前创建的行没有明文（`secretPlain` 为 null），永远也拿不回来。
 * 这类行显示「旧 Key 不可查看」并提示重建，**不显示掩码**：
 * 掩码会让人以为"值还在，只是看不到"，而实际上库里真的没有。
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

/** 刚刚复制过的 Key 主键，用于把按钮文案切成"已复制"一小会儿 */
const copiedPk = ref<string | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

const columns: Column[] = [
  { key: 'name', label: '名称', width: '1fr' },
  { key: 'secret', label: 'Key', width: '2.2fr' },
  { key: 'scopes', label: '作用域', width: '0.9fr' },
  { key: 'usage', label: '今日消耗', width: '1.1fr' },
  { key: 'status', label: '状态', width: '80px' },
  { key: 'actions', label: '操作', width: '150px', align: 'right' },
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

/**
 * 每个 Key 的今日消耗（D-67）。
 *
 * ── 为什么按 Key 归集是有意义的 ──
 * 一个 Key 对应一个使用场景（编辑器、脚本、某台机器）。问"这个 Key 花了多少"
 * 就是问"这个场景花了多少"，而这正是决定要不要限流/轮换的依据。
 *
 * ── 时间窗固定「当天」而不是可切 ──
 * 这页的主操作是"这月/今天谁用得凶"，而额度与配额都是按天算的。
 * 加时间窗切换会让这页变成第二个总览，而它该保持轻。
 *
 * 独立加载且失败静默：Key 管理本身不该因为统计接口挂了而不可用。
 */
const keyUsage = ref<Record<string, { requests: number; tokens: number; failed: number }>>({});

async function loadUsage(): Promise<void> {
  try {
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const st = await api.stats({ from: start.toISOString(), to: now.toISOString() });
    const next: Record<string, { requests: number; tokens: number; failed: number }> = {};
    for (const u of st.byClientKey) {
      if (!u.clientKeyPk) continue;
      next[u.clientKeyPk] = {
        requests: u.requests,
        tokens: u.inputTokens + u.outputTokens,
        failed: u.failed,
      };
    }
    keyUsage.value = next;
  } catch {
    keyUsage.value = {};
  }
}

onMounted(async () => {
  await Promise.all([load(), loadUsage()]);
});

/** token 缩写：这一列要与 Key 那一长串并列，长数字会把表格挤变形 */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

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
    await api.createClientKey({
      name: name.value.trim(),
      ...(scopeList.length > 0 ? { scopes: scopeList } : {}),
    });
    formOpen.value = false;
    toast('已创建，Key 已出现在下方列表里', 'ok');
    await load();
  } catch (e) {
    formError.value = e instanceof ApiError ? e.display : String(e);
  } finally {
    saving.value = false;
  }
}

/**
 * 复制某一行的明文。
 *
 * `navigator.clipboard` 在非安全上下文（http 且非 localhost）会抛 ——
 * 这里降级到"选中该行文本"，让使用者直接 Ctrl+C。
 * 静默失败会让人以为复制成功，粘出来是空的，那种错最难发现。
 */
async function copyKey(row: ClientKeyView): Promise<void> {
  if (!row.secretPlain) return;
  try {
    await navigator.clipboard.writeText(row.secretPlain);
    copiedPk.value = row.clientKeyPk;
    if (copiedTimer) clearTimeout(copiedTimer);
    /* 1.6s 后恢复按钮文案：只给一个"确实复制了"的瞬时反馈，不常驻 */
    copiedTimer = setTimeout(() => {
      copiedPk.value = null;
      copiedTimer = null;
    }, 1600);
  } catch {
    toast('浏览器拒绝了剪贴板访问，请手动选中复制', 'bad');
  }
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
          客户端调用网关时用的 Key。点击 Key 可复制，随时可回看。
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
      <!--
        Key 列：整行等宽显示完整明文，点击复制。
        用 <button> 而不是纯文本 + 旁边一个复制按钮：
        点 Key 本身是最自然的动作，少一个需要瞄准的目标。
      -->
      <template #secret="{ row }">
        <span v-if="!(row as unknown as ClientKeyView).secretPlain" class="key-old">
          旧 Key 不可查看（创建于该功能上线前，请重建）
        </span>
        <button
          v-else
          type="button"
          class="key-cell"
          :title="`点击复制：${(row as unknown as ClientKeyView).secretPlain}`"
          @click="copyKey(row as unknown as ClientKeyView)"
        >
          <code class="key-cell__text">{{ (row as unknown as ClientKeyView).secretPlain }}</code>
          <span class="key-cell__hint">
            {{ copiedPk === (row as unknown as ClientKeyView).clientKeyPk ? '已复制' : '复制' }}
          </span>
        </button>
      </template>

      <template #scopes="{ row }">
        <span v-if="(row as unknown as ClientKeyView).scopes.length === 0" class="muted">全部</span>
        <span v-else class="mono">{{ (row as unknown as ClientKeyView).scopes.join(', ') }}</span>
      </template>

      <template #usage="{ row }">
        <!--
          没有消耗记录时显示 "—" 而不是 "0 tok"：
          0 会被读成"测出来是零消耗"，而真实含义是"今天没用过"。
          两者对"要不要停用这个 Key"的判断完全不同。
        -->
        <span v-if="keyUsage[(row as unknown as ClientKeyView).clientKeyPk]" class="usage">
          <span class="usage__tok mono">
            {{ fmtTokens(keyUsage[(row as unknown as ClientKeyView).clientKeyPk]!.tokens) }} tok
          </span>
          <span class="usage__req mono">
            {{ keyUsage[(row as unknown as ClientKeyView).clientKeyPk]!.requests }} 次
            <span
              v-if="keyUsage[(row as unknown as ClientKeyView).clientKeyPk]!.failed > 0"
              class="usage__fail"
            >
              · {{ keyUsage[(row as unknown as ClientKeyView).clientKeyPk]!.failed }} 失败
            </span>
          </span>
        </span>
        <span v-else class="muted">—</span>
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
/* 今日消耗：主数字在上、请求数在下，两行比一行并排更省宽度 */
.usage { display: flex; flex-direction: column; gap: 1px; }
.usage__tok { font-size: var(--t-sm); color: var(--fg-2); }
.usage__req { font-size: var(--t-2xs); color: var(--fg-4); }
.usage__fail { color: var(--warn); }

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


/**
 * Key 单元格：整行可点，等宽字体给密文，右侧一个小提示。
 *
 * 用 `word-break: break-all` 而不是 `text-overflow: ellipsis`：
 * 密文被截断成 `sk-airouter-eyJhbGci…` 看着像"只显示了一部分"，
 * 会让人怀疑是不是又被掩码了。宁可换行显示完整值 ——
 * 这一页存在的意义就是"能看见完整 Key"。
 */
.key-cell {
  display: flex;
  align-items: center;
  gap: var(--s-4);
  width: 100%;
  min-width: 0;
  padding: var(--s-2) var(--s-3);
  margin: calc(var(--s-2) * -1) calc(var(--s-3) * -1);
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--fg-2);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--dur) var(--ease), border-color var(--dur) var(--ease),
    color var(--dur) var(--ease);
}

.key-cell:hover { background: var(--wash-1); border-color: var(--border); color: var(--fg); }
.key-cell:focus-visible { outline: 2px solid var(--neon); outline-offset: -1px; }

.key-cell__text {
  flex: 1;
  min-width: 0;
  font-family: var(--font);
  font-size: var(--t-sm);
  word-break: break-all;
  line-height: 1.5;
}

.key-cell__hint {
  flex: none;
  font-size: var(--t-xs);
  color: var(--fg-4);
  opacity: 0;
  transition: opacity var(--dur) var(--ease);
}
.key-cell:hover .key-cell__hint,
.key-cell:focus-visible .key-cell__hint { opacity: 1; }

/* 历史遗留：迁移前创建的 Key 没有明文可显示，如实说明而不是画掩码 */
.key-old { font-size: var(--t-sm); color: var(--fg-4); }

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
