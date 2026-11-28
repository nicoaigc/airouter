/**
 * 目录路径拼接的边界（回归）。
 *
 * 这个文件单独存在，是因为踩过一次真实的 404：
 * `assertCatalogPath` 自己实现了一遍拼接，没处理"base 已含 /v1"，
 * 于是 `https://api.x.com/v1` 变成 `https://api.x.com/v1/v1/models`。
 *
 * 而 upstream 的 `buildUpstreamUrl` 早就处理过这件事 ——
 * 同一件事有两份实现，其中一份必然会漂移。
 * 这组测试就是防止它再漂回去。
 */
import { describe, it, expect } from 'vitest';
import { assertCatalogPath } from '@airouter/catalog';
import { buildUpstreamUrl } from '@airouter/upstream';

describe('assertCatalogPath', () => {
  it('base 不含 /v1 时正常拼接', () => {
    expect(assertCatalogPath('https://api.example.com')).toBe('https://api.example.com/v1/models');
  });

  it('base 已含 /v1 时不重复加（这是那个 404 的回归）', () => {
    expect(assertCatalogPath('https://api.example.com/v1')).toBe('https://api.example.com/v1/models');
  });

  it('base 末尾带斜杠也能正确处理', () => {
    expect(assertCatalogPath('https://api.example.com/v1/')).toBe('https://api.example.com/v1/models');
    expect(assertCatalogPath('https://api.example.com/')).toBe('https://api.example.com/v1/models');
  });

  /**
   * 与 upstream 的行为必须一致 —— 两条路径（普通转发、目录拉取）
   * 拼出来的 URL 规则不同，会让"转发能通但目录 404"这种问题极难排查。
   */
  it('与 buildUpstreamUrl 对 /v1/models 的结果一致', () => {
    for (const base of [
      'https://api.example.com',
      'https://api.example.com/v1',
      'https://api.example.com/v1/',
      'https://api.example.com/',
      'https://ark.cn-beijing.volces.com/api/plan/v3',
      'https://ark.cn-beijing.volces.com/api/plan',
    ]) {
      expect(assertCatalogPath(base)).toBe(buildUpstreamUrl(base, '/v1/models'));
    }
  });
});
