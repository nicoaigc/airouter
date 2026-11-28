/**
 * 插件 loader baseUrl 改写（D-57）。
 *
 * ── 现场 ──
 * 账户表的 `openai_base_url` 是安装器从 `allowedOutboundHosts[0]` 推出的
 * 占位值；插件真正的数据面地址由 `auth.loader()` 给出。过去四条投递路径
 * 都拿占位值拼 URL，于是：
 *
 *   CodeArts 账户  https://agentarts.cn-southwest-2.myhuaweicloud.com
 *   loader 声明    https://snap-access.cn-north-4.myhuaweicloud.com/api/v2
 *
 * 插件的 `signedFetch` 只给 snap-access / opengw 这些 host 签名，收到占位
 * host 直接回 400「refusing to sign a request」。AutoClaw 之类忽略 URL
 * 自己拼的插件侥幸没事，所以这个洞一直没被发现。
 *
 * 这组用例钉住：host 与路径前缀要一起改；豆包（/v1 前缀）与无前缀插件
 * 的行为逐字不变；白名单外的 host 不许被改写。
 */
import { describe, it, expect, vi } from 'vitest';
import type { RuntimeFetch } from '@airouter/plugins';
import { rewritePluginUrl, bindPluginBaseUrl } from '../src/plugin-bridge';

const CODEARTS_LOADER = 'https://snap-access.cn-north-4.myhuaweicloud.com/api/v2';
const PLACEHOLDER = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/chat/completions';

describe('rewritePluginUrl', () => {
  it('CodeArts：换 host 并把 /api/v2 前缀接在业务路径前', () => {
    expect(rewritePluginUrl(CODEARTS_LOADER, PLACEHOLDER))
      .toBe('https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions');
  });

  it('不能只换 host：/api/v2/v1/chat/completions 是错的', () => {
    const url = rewritePluginUrl(CODEARTS_LOADER, PLACEHOLDER);
    expect(new URL(url).pathname).not.toContain('/v1/v1');
    expect(new URL(url).pathname).not.toBe('/api/v2/v1/chat/completions');
  });

  it('豆包：loader 的 /v1 前缀与原业务路径同义，结果不变', () => {
    const original = 'https://doubao-work.invalid/v1/chat/completions';
    expect(rewritePluginUrl('https://doubao-work.invalid/v1', original)).toBe(original);
  });

  it('无路径前缀（AutoClaw homeHost）：只换 host，路径原样', () => {
    expect(rewritePluginUrl('https://autoglm-api.autoglm.ai', PLACEHOLDER))
      .toBe('https://autoglm-api.autoglm.ai/v1/chat/completions');
  });

  it('Anthropic 协议转换后的 /v1/messages 也要去掉网关的 /v1', () => {
    const original = 'https://agentarts.cn-southwest-2.myhuaweicloud.com/v1/messages';
    expect(new URL(rewritePluginUrl(CODEARTS_LOADER, original)).pathname).toBe('/api/v2/messages');
  });

  it('query 与尾部斜杠不丢', () => {
    const url = rewritePluginUrl(CODEARTS_LOADER + '/', PLACEHOLDER + '?a=1');
    expect(url).toBe('https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions?a=1');
  });

  it('loader baseURL 不合法时原样返回，不能让请求必失败', () => {
    expect(rewritePluginUrl('not a url', PLACEHOLDER)).toBe(PLACEHOLDER);
    expect(rewritePluginUrl('', PLACEHOLDER)).toBe(PLACEHOLDER);
  });
});

function recordingFetch() {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    seen.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }) as RuntimeFetch;
  return { fetchImpl, seen };
}

describe('bindPluginBaseUrl', () => {
  const allowedHosts = ['snap-access.cn-north-4.myhuaweicloud.com'];

  it('白名单内的 host → 插件 fetch 收到改写后的地址', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const wrapped = bindPluginBaseUrl({
      loaderBaseUrl: CODEARTS_LOADER, allowedHosts, fetch: fetchImpl,
    });
    await wrapped(PLACEHOLDER, { method: 'POST' });
    expect(seen).toEqual(['https://snap-access.cn-north-4.myhuaweicloud.com/api/v2/chat/completions']);
  });

  it('loader 没给 baseUrl → 原 fetch 原样使用', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const wrapped = bindPluginBaseUrl({ loaderBaseUrl: undefined, allowedHosts, fetch: fetchImpl });
    expect(wrapped).toBe(fetchImpl);
    await wrapped(PLACEHOLDER);
    expect(seen).toEqual([PLACEHOLDER]);
  });

  it('白名单外的 host → 不改写，保持旧行为并留痕', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { fetchImpl, seen } = recordingFetch();
      const wrapped = bindPluginBaseUrl({
        loaderBaseUrl: 'https://elsewhere.example/api/v2', allowedHosts, fetch: fetchImpl,
      });
      await wrapped(PLACEHOLDER);
      expect(seen).toEqual([PLACEHOLDER]);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('传 Request 时原样透传，不重建 body 流', async () => {
    const { fetchImpl, seen } = recordingFetch();
    const wrapped = bindPluginBaseUrl({
      loaderBaseUrl: CODEARTS_LOADER, allowedHosts, fetch: fetchImpl,
    });
    await wrapped(new Request(PLACEHOLDER, { method: 'POST', body: '{}' }));
    expect(seen).toEqual([PLACEHOLDER]);
  });
});
