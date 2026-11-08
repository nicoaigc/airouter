#!/usr/bin/env node
/**
 * 20 并发长稳压测（NFR-04 / NFR-14）。
 *
 * ── 为什么必须用真实 socket 而不是 inject ──
 *
 * inject 绕过网络栈，测不出连接建立、TCP 缓冲、event-loop 在真实 IO
 * 下的表现。而 NFR-14 要的恰恰是 event-loop lag —— 它在 inject 下
 * 永远是 0，因为根本没有 IO 在跑。
 *
 * ── 为什么必须采集 event-loop lag ──
 *
 * "20 并发都成功了"不代表没问题。一个把所有工作塞进同步代码的实现
 * 也能让 20 个请求全部成功，只是每个都等 5 秒。
 * lag 是唯一能区分"真快"与"看着快"的指标：
 * 它测的是"定时器该触发时，实际晚了多久"。
 *
 * ── 用法 ──
 *   node scripts/verify/load-test.mjs                    # 默认 20 并发 / 30 秒
 *   CONCURRENCY=20 DURATION_SEC=30 node scripts/verify/load-test.mjs
 *   BASE=http://127.0.0.1:39000 node scripts/verify/load-test.mjs
 *
 * 长稳模式（NFR-04 / NFR-19）：30 分钟 + 期间 3 次模型目录刷新。
 *   DURATION_SEC=1800 REFRESH_TIMES=3 SAMPLE_INTERVAL_SEC=30 \
 *     node scripts/verify/load-test.mjs
 *
 * 需要先起一个带 mock 上游的全栈环境（本脚本会自建，不需要外部依赖）。
 */
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONCURRENCY = Number(process.env.CONCURRENCY ?? 20);
const DURATION_SEC = Number(process.env.DURATION_SEC ?? 30);
const WARMUP_SEC = Number(process.env.WARMUP_SEC ?? 3);
/** NFR-19：稳态期间触发的目录刷新次数；0 表示短时基线模式。 */
const REFRESH_TIMES = Number(process.env.REFRESH_TIMES ?? 0);
/** NFR-04：内存/请求数采样间隔（秒），用于看长稳曲线是否平稳。 */
const SAMPLE_INTERVAL_SEC = Number(process.env.SAMPLE_INTERVAL_SEC ?? 30);

/**
 * 用 pathToFileURL 而不是拼字符串路径。
 *
 * Windows 上 `import('D:/x/y.ts')` 会被当成 `d:` 协议报
 * ERR_UNSUPPORTED_ESM_URL_SCHEME —— 动态 import 必须给 file:// URL。
 * 这个坑在 Linux 上完全不会出现，所以很容易到换机器才发现。
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const asUrl = (rel) => pathToFileURL(`${ROOT}/${rel}`).href;

process.env.AIROUTER_ALLOW_LOOPBACK_UPSTREAM = '1';

/* ── 起一个极轻的 mock 上游 ── */
const upstream = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    /**
     * 目录刷新走的是同一个 mock 上游的 `/v1/models`。
     * 返回合法目录而不是 chat completion，让刷新走**成功路径**
     * （真的写 model_catalog + sync_runs），才能测出后台任务的实际开销。
     */
    if ((req.url ?? '').includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-load',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upPort = upstream.address().port;

/* ── 起网关（真实 PGlite + 真实 HTTP）── */
const { buildApp } = await import(asUrl('packages/api/src/index.ts'));
const { createPgliteDatabase, runMigrations, loadMigrationSql } = await import(asUrl('packages/storage/src/db.ts'));
const { createSupplier, addKey, createRouteAlias, addBinding, createClientKey } =
  await import(asUrl('packages/admin/src/index.ts'));

const handle = createPgliteDatabase();
const { sqlText } = loadMigrationSql(`${ROOT}/packages/storage/drizzle/`);
await runMigrations(handle.db, sqlText);

const acc = await createSupplier(handle.db, {
  name: 'load-upstream',
  providerType: 'openai_compatible',
  openaiBaseUrl: `http://127.0.0.1:${upPort}/v1`,
});
await addKey(handle.db, acc.accountPk, { secret: 'sk-load-upstream-0001' });
await createRouteAlias(handle.db, { alias: 'load-alias' });
await addBinding(handle.db, 'load-alias', { accountPk: acc.accountPk, realModel: 'mock-model' });
const ck = await createClientKey(handle.db, { name: 'load-client' });

const app = await buildApp({ logger: false, database: handle.db });
await app.listen({ port: 0, host: '127.0.0.1' });
const port = app.server.address().port;
const BASE = `http://127.0.0.1:${port}`;

/* ── 指标采集 ── */
const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();

const latencies = [];
let ok = 0;
let failed = 0;
const statusCounts = new Map();
const scriptStart = Date.now();
let firstErrorBody = null;

function oneRequest() {
  const t0 = performance.now();
  const payload = JSON.stringify({
    model: 'load-alias',
    messages: [{ role: 'user', content: 'load test' }],
  });

  return fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${ck.secret}`,
      'content-length': String(Buffer.byteLength(payload)),
    },
    body: payload,
  }).then(async (res) => {
    // 必须读掉 body，否则连接不会释放，测出来的是"连接泄漏"
    const text = await res.text();
    const ms = performance.now() - t0;
    latencies.push(ms);
    statusCounts.set(res.status, (statusCounts.get(res.status) ?? 0) + 1);
    if (res.status === 200) ok += 1;
    else {
      failed += 1;
      // 只留第一条：长稳跑几十万请求，全记下来既没用也会撑爆内存。
      // all_failed 的 details 里有失败摘要，是定位长时故障的唯一线索。
      if (firstErrorBody === null) firstErrorBody = `HTTP ${res.status} @${((Date.now() - scriptStart) / 1000).toFixed(0)}s: ${text.slice(0, 500)}`;
    }
  }).catch(() => {
    const ms = performance.now() - t0;
    latencies.push(ms);
    failed += 1;
    statusCounts.set(0, (statusCounts.get(0) ?? 0) + 1);
  });
}

/** 一个 worker 反复发请求，直到 deadline */
async function worker(deadline) {
  while (Date.now() < deadline) {
    await oneRequest();
  }
}

const pct = (arr, p) => {
  if (arr.length === 0) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
};

console.log('══════════════════════════════════════════════════');
console.log(`并发 ${CONCURRENCY}  预热 ${WARMUP_SEC}s  稳态 ${DURATION_SEC}s`);
console.log('══════════════════════════════════════════════════');

/* ── 预热：让 JIT 与连接池进入稳态，不计入指标 ── */
await Promise.all(Array.from({ length: CONCURRENCY }, () => worker(Date.now() + WARMUP_SEC * 1000)));
latencies.length = 0;
ok = 0;
failed = 0;
statusCounts.clear();
histogram.reset();

/* ── 稳态压测 ── */
const t0 = Date.now();
const DEADLINE = t0 + DURATION_SEC * 1000;
const refreshResults = [];
const samples = [];

/**
 * NFR-19：在稳态期间真触发一次目录刷新，并用**独立的 lag 直方图**
 * 单独测这个窗口。
 *
 * 注意口径：这是「刷新窗口内的 lag 分布」，不是「刷新带来的增量」。
 * 严格的增量需要跑两次同长度压测（有/无刷新）再相减，耗时翻倍；
 * 这里输出的是**观测值**，下方报告会明确标注不能据此直接判定达标。
 */
async function runRefresh(n) {
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const started = performance.now();
  let http = 'error';
  let text = '';
  try {
    const res = await fetch(`${BASE}/api/v1/admin/model-catalog/refresh`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-airouter-local': '1' },
    });
    http = String(res.status);
    text = await res.text();
  } catch (e) {
    text = String(e);
  }
  h.disable();
  let summary = null;
  try { summary = JSON.parse(text).summary ?? null; } catch { /* 非 JSON 响应照实留空 */ }
  return {
    n,
    atSec: (Date.now() - t0) / 1000,
    latencyMs: performance.now() - started,
    http,
    ok: summary ? summary.ok : 0,
    failed: summary ? summary.failed : 0,
    lagP99: h.percentile(99) / 1e6,
    lagMax: h.max / 1e6,
  };
}

/** 刷新按 (1..N)/(N+1) 均匀分布，避免全挤在开头或结尾。 */
const refreshLoop = (async () => {
  for (let i = 1; i <= REFRESH_TIMES; i += 1) {
    const dueAt = t0 + (DURATION_SEC * 1000 * i) / (REFRESH_TIMES + 1);
    const wait = dueAt - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    if (Date.now() >= DEADLINE) break;
    refreshResults.push(await runRefresh(i));
  }
})();

/** NFR-04：长稳期间采样内存与累计请求，看曲线是否随请求数单调膨胀。 */
const sampleLoop = (async () => {
  while (Date.now() < DEADLINE) {
    const wait = Math.min(SAMPLE_INTERVAL_SEC * 1000, Math.max(1000, DEADLINE - Date.now()));
    await new Promise((r) => setTimeout(r, wait));
    if (Date.now() >= DEADLINE) break;
    const m = process.memoryUsage();
    samples.push({
      atSec: (Date.now() - t0) / 1000,
      requests: ok + failed,
      ok,
      failed,
      heapMB: m.heapUsed / 1048576,
      rssMB: m.rss / 1048576,
    });
  }
})();

await Promise.all([
  ...Array.from({ length: CONCURRENCY }, () => worker(DEADLINE)),
  refreshLoop,
  sampleLoop,
]);
const elapsedSec = (Date.now() - t0) / 1000;

histogram.disable();

/* ── 报告 ── */
const total = ok + failed;
const lag = {
  p50: histogram.percentile(50) / 1e6,
  p95: histogram.percentile(95) / 1e6,
  p99: histogram.percentile(99) / 1e6,
  max: histogram.max / 1e6,
};

console.log('\n── 结果 ──');
console.log(`  总请求      ${total}（${(total / elapsedSec).toFixed(1)} RPS）`);
console.log(`  成功 / 失败  ${ok} / ${failed}`);
console.log(`  成功率      ${total > 0 ? ((ok / total) * 100).toFixed(2) : '0.00'}%`);
console.log('\n── 延迟（ms）──');
console.log(`  P50 ${pct(latencies, 50).toFixed(1)}   P95 ${pct(latencies, 95).toFixed(1)}   P99 ${pct(latencies, 99).toFixed(1)}`);
console.log('\n── event-loop lag（ms，NFR-14 要求 P99 ≤ 50）──');
console.log(`  P50 ${lag.p50.toFixed(2)}   P95 ${lag.p95.toFixed(2)}   P99 ${lag.p99.toFixed(2)}   max ${lag.max.toFixed(2)}`);
console.log('\n── 状态码分布 ──');
for (const [code, n] of [...statusCounts.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${code === 0 ? 'connection_error' : code}: ${n}`);
}
if (firstErrorBody !== null) {
  console.log(`\n  首个非 200 响应：${firstErrorBody}`);
}
const firstFailSample = samples.find((s) => s.failed > 0);
if (firstFailSample) {
  console.log(`  首次记录到失败的采样点 @${firstFailSample.atSec.toFixed(0)}s（当时累计失败 ${firstFailSample.failed}）`);
}

/* ── NFR-19：后台目录刷新对 lag 的影响 ── */
if (REFRESH_TIMES > 0) {
  console.log('\n── NFR-19 稳态期间的目录刷新 ──');
  for (const r of refreshResults) {
    console.log(
      `  #${r.n} @${r.atSec.toFixed(0)}s  HTTP ${r.http}  ok/失败 ${r.ok}/${r.failed}` +
      `  耗时 ${r.latencyMs.toFixed(1)}ms  窗口 lag P99 ${r.lagP99.toFixed(2)}ms  max ${r.lagMax.toFixed(2)}ms`
    );
  }
  if (refreshResults.length > 0) {
    const worst = Math.max(...refreshResults.map((r) => r.lagP99));
    console.log(
      `  全窗口 lag P99 ${lag.p99.toFixed(2)}ms；刷新窗口最差 ${worst.toFixed(2)}ms` +
      `（差 ${(worst - lag.p99).toFixed(2)}ms，NFR-19 要求增量 ≤ 10ms）`
    );
    console.log('  ⚠ 口径说明：独立短窗口的 P99 样本量远小于全窗口，两者相减只是**观测值**。');
    console.log('    严格的增量验收需要「有刷新 / 无刷新」两次同长度压测相减，本脚本未做双跑。');
  }
}

/* ── NFR-04：长稳曲线 ── */
if (samples.length > 1) {
  const first = samples[0];
  const last = samples[samples.length - 1];
  const peakRss = Math.max(...samples.map((s) => s.rssMB));
  console.log('\n── NFR-04 长稳曲线（内存 / 累计请求）──');
  console.log(`  ${samples.length} 个采样点，间隔约 ${SAMPLE_INTERVAL_SEC}s`);
  console.log(`  首点 @${first.atSec.toFixed(0)}s  heap ${first.heapMB.toFixed(1)}MB  rss ${first.rssMB.toFixed(1)}MB  累计 ${first.requests}`);
  console.log(`  末点 @${last.atSec.toFixed(0)}s  heap ${last.heapMB.toFixed(1)}MB  rss ${last.rssMB.toFixed(1)}MB  累计 ${last.requests}`);
  console.log(`  heap 变化 ${(last.heapMB - first.heapMB).toFixed(1)}MB  峰值 rss ${peakRss.toFixed(1)}MB`);
  console.log('  连接泄漏：本脚本以「零失败 + 请求持续完成 + heap 不随累计请求单调膨胀」近似观察；');
  console.log('            严格的连接数曲线需外部采集 socket 计数，此处未做。');
}

/* ── 判定 ── */
const problems = [];
if (failed > 0) problems.push(`${failed} 个请求失败`);
if (lag.p99 > 50) problems.push(`event-loop lag P99 ${lag.p99.toFixed(1)}ms > 50ms（NFR-14）`);
if (pct(latencies, 99) > 5000) problems.push(`P99 延迟 ${pct(latencies, 99).toFixed(0)}ms 过高`);
if (REFRESH_TIMES > 0 && refreshResults.length < REFRESH_TIMES) {
  problems.push(`计划 ${REFRESH_TIMES} 次目录刷新，实际只完成 ${refreshResults.length} 次（NFR-19）`);
}
if (REFRESH_TIMES > 0 && refreshResults.some((r) => r.http !== '200')) {
  problems.push('存在目录刷新未返回 200 的情况，后台负载并非成功路径，lag 观测值不可用于验收');
}

console.log('\n══════════════════════════════════════════════════');
if (problems.length === 0) {
  console.log('✓ 通过：零失败，lag P99 在阈值内');
} else {
  console.log('✗ 未通过：');
  for (const p of problems) console.log(`   - ${p}`);
}

/**
 * 环境说明：必须打出来，否则这组数字会被当成"生产性能"引用。
 *
 * PGlite 是编译成 WASM 的 Postgres，**它跑在与网关同一个 event loop 上**。
 * 真实 PG 是独立进程，查询通过 socket 异步完成，不占本进程的 loop。
 *
 * 所以这里的 lag 数字是**上界**：它包含了数据库计算本身。
 * 换成真 PG 后 lag 应当明显更低 —— 但那需要额外起一个 PG 实例，
 * 本脚本刻意保持"一条命令可跑"，故用 PGlite 并在此标注局限。
 */
if (lag.p99 > 30) {
  console.log('\n注意：lag P99 偏高，可能不是应用代码问题。');
  console.log('  本压测用 PGlite（WASM 版 Postgres），它与网关共享同一个 event loop；');
  console.log('  真实 PG 是独立进程，lag 应显著更低。要测真实基线请用 DATABASE_URL 指向真 PG。');
}
console.log('══════════════════════════════════════════════════');

await app.close();
await handle.close();
await new Promise((r) => upstream.close(() => r()));
process.exit(problems.length === 0 ? 0 : 1);
