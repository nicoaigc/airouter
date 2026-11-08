#!/usr/bin/env node
/**
 * 验证 NFR-13 的最后一环：dispatcher 真的把连接钉死在已校验的 IP 上。
 *
 * 为什么单独一个脚本而不是单测：单测能验"校验逻辑对不对"，
 * 验不了"fetch 到底有没有用这个 dispatcher"。后者只有真起连接才看得出来，
 * 而这一步恰恰是整道防线最容易漏的地方（传了 dispatcher 才算生效）。
 *
 * 判据设计：
 *   用一个不存在的域名 + 钉住一个不可达的公网 IP。
 *   - 若报 DNS 解析失败（ENOTFOUND / getaddrinfo）→ pinning 没生效
 *   - 若报连接失败（fetch failed / ETIMEDOUT / ECONNREFUSED）→ pinning 生效
 * 这个判据不依赖目标可达性，所以离线环境下结论依然成立。
 *
 * 用法：node scripts/verify/ssrf-pinning.mjs
 */
import { prepareSecureDispatcher, resolveAndCheck } from '../../packages/upstream/src/dns-guard.ts';

let pass = 0;
let fail = 0;
const check = (label, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓', label); }
  else { fail++; console.log('  ✗', label, extra); }
};

console.log('1) 域名解析到内网/环回必须被拒');
{
  const loop = await resolveAndCheck('evil.example.com', {
    lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  check('解析到 127.0.0.1 → 拒绝', !loop.ok && loop.reason === 'resolves_to_loopback');

  const priv = await resolveAndCheck('internal.example.com', {
    lookupImpl: async () => [{ address: '10.0.0.5', family: 4 }],
  });
  check('解析到 10.0.0.5 → 拒绝', !priv.ok && priv.reason === 'resolves_to_private');

  const mixed = await resolveAndCheck('mixed.example.com', {
    lookupImpl: async () => [
      { address: '104.18.0.1', family: 4 },
      { address: '192.168.1.1', family: 4 },
    ],
  });
  check('多记录中有一条内网 → 整体拒绝（不能只查第一条）', !mixed.ok);

  const meta = await resolveAndCheck('metadata.example.com', {
    lookupImpl: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  check('解析到云元数据地址 → 拒绝', !meta.ok);
}

console.log('2) 公网目标放行且钉住指定 IP');
{
  const prep = await prepareSecureDispatcher('http://pinning-test.example.com:9', {
    lookupImpl: async () => [{ address: '192.0.2.1', family: 4 }],
    timeoutMs: 2000,
  });
  check('prepare 通过', prep.ok);
  if (prep.ok) {
    check('钉住的正是校验过的 IP', prep.address === '192.0.2.1', prep.address);

    try {
      await fetch('http://pinning-test.example.com:9/x', {
        dispatcher: prep.dispatcher,
        signal: AbortSignal.timeout(2500),
      });
      check('不该连通（该 IP 不可达）', false, '意外连上了');
    } catch (e) {
      const msg = String(e?.message ?? '') + String(e?.cause?.code ?? '');
      const isDnsError = msg.includes('ENOTFOUND') || msg.includes('getaddrinfo');
      check('失败发生在连接层而非 DNS 层（证明 lookup 被覆盖）', !isDnsError, msg.slice(0, 140));
    }
    await prep.dispatcher.close();
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
