<script setup lang="ts">
/**
 * 使用指南（对应原型 P1）。
 *
 * 纯静态内容 + 两个探针状态。这里刻意不接管理面 API：
 * /health 与 /ready 不在 /api/v1/admin 前缀下，也不受本机边界 hook 约束，
 * 用原生 fetch 即可；若为此改 request() 的 BASE，反而会把豁免面扩大。
 *
 * FR-19 要求「新旧路径并列说明」，所以兼容路径与规范路径都写出来，
 * 并明确 Deprecation / Sunset 头只是提示、不豁免鉴权。
 */
import { onMounted, ref } from 'vue';
import AppButton from '../components/AppButton.vue';

interface ReadyInfo {
  status: string;
  checks?: { database?: string; plugins?: string };
}

const health = ref<'checking' | 'ok' | 'bad'>('checking');
const ready = ref<ReadyInfo | null>(null);
const readyHttpOk = ref(false);

async function load(): Promise<void> {
  health.value = 'checking';
  ready.value = null;
  readyHttpOk.value = false;
  try {
    const h = await fetch('/health');
    health.value = h.ok ? 'ok' : 'bad';
    const r = await fetch('/ready');
    ready.value = (await r.json()) as ReadyInfo;
    readyHttpOk.value = r.ok;
  } catch {
    health.value = 'bad';
  }
}

onMounted(load);

const endpoints = [
  { label: 'OpenAI 规范路径', path: '/v1/chat/completions', legacy: '/openai/v1/chat/completions' },
  { label: 'Anthropic 规范路径', path: '/v1/messages', legacy: '/anthropic/v1/messages' },
  { label: '模型列表', path: '/v1/models', legacy: '/openai/v1/models' },
];

const snippets = [
  {
    title: 'OpenAI SDK',
    code: `from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:39000/v1",
    api_key="<你的客户端 Key>",
)
resp = client.chat.completions.create(
    model="<模型别名>",
    messages=[{"role": "user", "content": "hello"}],
)`,
  },
  {
    title: 'Anthropic SDK',
    code: `from anthropic import Anthropic

client = Anthropic(
    base_url="http://127.0.0.1:39000",   # SDK 会自己补 /v1
    api_key="<你的客户端 Key>",
)
msg = client.messages.create(
    model="<模型别名>",
    max_tokens=1024,
    messages=[{"role": "user", "content": "hello"}],
)`,
  },
  {
    title: 'curl（流式）',
    code: `curl -N http://127.0.0.1:39000/v1/chat/completions \\
  -H "Authorization: Bearer <你的客户端 Key>" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"<模型别名>","stream":true,
       "messages":[{"role":"user","content":"hello"}]}'`,
  },
];
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1 class="page-title">使用指南</h1>
        <p class="page-sub">
          网关只监听 <strong>127.0.0.1</strong>，没有账号与登录。
          客户端凭<strong>单一客户端 Key</strong> 调数据面；管理面另受本机边界与自定义头保护。
        </p>
      </div>
      <AppButton variant="ghost" @click="load">重新探测</AppButton>
    </header>

    <div class="status-grid">
      <div class="card status">
        <p class="card__label">/health</p>
        <p :class="['status__value', `status__value--${health}`]">
          {{ health === 'checking' ? '探测中…' : health === 'ok' ? 'ok' : '不可达' }}
        </p>
        <p class="card__hint">存活探针；不代表依赖已就绪。</p>
      </div>
      <div class="card status">
        <p class="card__label">/ready</p>
        <p :class="['status__value', readyHttpOk ? 'status__value--ok' : 'status__value--bad']">
          {{ ready?.status ?? (health === 'checking' ? '探测中…' : '不可达') }}
        </p>
        <p class="card__hint">
          数据库 {{ ready?.checks?.database ?? '—' }} · 插件 {{ ready?.checks?.plugins ?? '—' }}
        </p>
      </div>
      <div class="card status">
        <p class="card__label">监听地址</p>
        <p class="status__value mono">127.0.0.1:39000</p>
        <p class="card__hint">固定常量，不接受环境变量覆盖（NFR-16）。</p>
      </div>
    </div>

    <h2 class="section-title">1 · 准备两样东西</h2>
    <div class="steps">
      <div class="card step">
        <span class="step__num">01</span>
        <div>
          <h3 class="step__title">创建客户端 Key</h3>
          <p class="step__body">
            到 <a href="/client-keys" class="link" data-route>API Keys</a> 新建。
            <strong>明文只在创建时显示一次</strong>，之后只能看到掩码，请立即保存。
          </p>
        </div>
      </div>
      <div class="card step">
        <span class="step__num">02</span>
        <div>
          <h3 class="step__title">配置上游与别名</h3>
          <p class="step__body">
            在 <a href="/suppliers" class="link" data-route>供应商</a> 填 base URL 与上游 Key，
            再到 <a href="/routing" class="link" data-route>智能路由</a> 建立「别名 → 真实模型」绑定。
            <strong>选路只认绑定</strong>，模型目录只用于展示与下拉选择。
          </p>
        </div>
      </div>
    </div>

    <h2 class="section-title">2 · 路径与兼容（FR-19）</h2>
    <div class="card">
      <table class="paths">
        <thead>
          <tr><th>用途</th><th>规范路径</th><th>兼容路径</th></tr>
        </thead>
        <tbody>
          <tr v-for="e in endpoints" :key="e.path">
            <td>{{ e.label }}</td>
            <td class="mono neon">{{ e.path }}</td>
            <td class="mono muted">{{ e.legacy }}</td>
          </tr>
        </tbody>
      </table>
      <p class="note">
        兼容路径可用且会带 <code>Deprecation</code> / <code>Sunset</code> 头，但<strong>不豁免鉴权</strong>。
        切换需一次性同时改 base URL 与客户端 Key，没有过渡期双 Key。
      </p>
    </div>

    <h2 class="section-title">3 · 接入示例</h2>
    <div class="snippets">
      <div v-for="s in snippets" :key="s.title" class="card snippet">
        <p class="card__label">{{ s.title }}</p>
        <pre class="snippet__code"><code>{{ s.code }}</code></pre>
      </div>
    </div>

    <h2 class="section-title">4 · 排障入口</h2>
    <div class="links">
      <a href="/overview" class="link-card" data-route>总览 · 成功率与用量 <span>→</span></a>
      <a href="/logs" class="link-card" data-route>请求日志 · 请求画像 <span>→</span></a>
      <a href="/alerts" class="link-card" data-route>告警 · 派生规则 <span>→</span></a>
      <a href="/config" class="link-card" data-route>系统配置 · 导入导出 <span>→</span></a>
    </div>
    <p class="note">
      请求与响应<strong>正文从不落库</strong>（D-14）。日志里只有请求画像（消息条数、体积、是否含图），
      想复现问题需要在客户端重发一次。
    </p>
  </section>
</template>

<style scoped>
.page-head { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--s-6); margin-bottom: var(--s-6); }
.page-title { font-size: var(--t-2xl); font-weight: 600; color: var(--fg); }
.page-sub { font-size: var(--t-sm); color: var(--fg-3); margin-top: var(--s-2); max-width: 720px; line-height: 1.7; }
.page-sub strong { color: var(--fg-2); }

.card { background: var(--card); border: 1px solid var(--border); border-radius: var(--r-lg); padding: var(--s-6); }
.card__label { font-size: var(--t-2xs); letter-spacing: 0.1em; color: var(--fg-4); text-transform: uppercase; }
.card__hint { font-size: var(--t-sm); color: var(--fg-4); margin-top: var(--s-3); line-height: 1.6; }

.status-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--s-5); margin-bottom: var(--s-8); }
.status__value { font-size: var(--t-xl); font-weight: 600; margin-top: var(--s-3); color: var(--fg); }
.status__value--ok { color: var(--ok); }
.status__value--bad { color: var(--bad); }
.status__value--checking { color: var(--fg-3); }

.section-title { font-size: var(--t-lg); font-weight: 600; color: var(--fg); margin: var(--s-8) 0 var(--s-5); }

.steps { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s-5); }
.step { display: flex; gap: var(--s-5); }
.step__num { font-family: var(--font); font-size: var(--t-lg); color: var(--neon); }
.step__title { font-size: var(--t-md); font-weight: 600; color: var(--fg); }
.step__body { font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7; margin-top: var(--s-3); }
.step__body strong { color: var(--fg-2); }

.link { color: var(--neon); text-decoration: none; border-bottom: 1px solid var(--neon-dim); }
.link:hover { color: var(--neon-hover); }

.paths { width: 100%; border-collapse: collapse; font-size: var(--t-sm); }
.paths th { text-align: left; color: var(--fg-3); font-weight: 500; padding: var(--s-3) var(--s-4); border-bottom: 1px solid var(--border); }
.paths td { padding: var(--s-3) var(--s-4); border-bottom: 1px solid var(--border); color: var(--fg-2); }
.paths tr:last-child td { border-bottom: none; }
.neon { color: var(--neon); }
.muted { color: var(--fg-4); }
.mono { font-family: var(--font); }

.note { font-size: var(--t-sm); color: var(--fg-3); line-height: 1.7; margin-top: var(--s-5); }
.note strong { color: var(--fg-2); }
code { font-family: var(--font); color: var(--neon); }

.snippets { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--s-5); }
.snippet__code {
  margin: var(--s-4) 0 0;
  padding: var(--s-5);
  background: var(--elevated);
  border: 1px solid var(--border-light);
  border-radius: var(--r-md);
  overflow-x: auto;
  font-family: var(--font);
  font-size: var(--t-sm);
  line-height: 1.6;
  color: var(--fg-2);
}
.snippet__code code { color: inherit; }

.links { display: grid; grid-template-columns: repeat(4, 1fr); gap: var(--s-4); }
.link-card {
  display: flex; justify-content: space-between; align-items: center;
  padding: var(--s-5); border: 1px solid var(--border); border-radius: var(--r-md);
  background: var(--card); color: var(--fg-2); font-size: var(--t-sm); text-decoration: none;
}
.link-card:hover { border-color: var(--neon-dim); color: var(--neon); }
.link-card span { color: var(--fg-4); }
</style>
