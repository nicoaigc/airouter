import { describe, it, expect } from 'vitest';
import { createPluginRegistry, validateManifest, isForbiddenOutboundHost } from '@airouter/plugins';

const valid = {
  id: 'demo-subscription',
  version: '0.1.0',
  permissions: {
    readablePaths: ['C:/Users/me/.agent/auth.json'],
    allowedOutboundHosts: ['api.example.com'],
    mayDecryptSecrets: false,
    mayReadSystemCredentials: true,
  },
  protocols: ['openai_chat'],
  /**
   * D-30 之后清单必须声明执行模型（声明式 `subscription` 或可执行 `runtime`），
   * 二者互斥。这里补上最小合法 subscription —— 真实清单
   * （copilot-sub / cursor-sub）本来就有这个字段。
   */
  subscription: {
    credentialPath: 'C:/Users/me/.agent/auth.json',
    credentialSource: { kind: 'json_field', fieldPath: 'token' },
    baseUrl: 'https://api.example.com',
    protocol: 'openai_chat',
    authStyle: 'bearer',
    models: [{ id: 'm1' }],
  },
};

describe('FR-23 插件清单与默认全停', () => {
  it('缺 permissions → 拒绝加载，其它插件不受影响', () => {
    const registry = createPluginRegistry();
    const reports: string[] = [];
    const bad = { id: 'bad', version: '1', protocols: ['openai_chat'] };
    expect(registry.register(bad, (r) => reports.push(r))).toBe(false);
    expect(registry.register(valid)).toBe(true);
    expect(reports[0]).toContain('plugin_manifest_invalid');
    expect(registry.countEnabled()).toBe(0);
  });

  it('合法清单注册后仍默认 enabled=false', () => {
    const registry = createPluginRegistry();
    registry.register(valid);
    expect(registry.summaries()[0]?.enabled).toBe(false);
    expect(registry.summaries()[0]?.autoDiscovery).toBe(false);
    expect(registry.enabledPlugins()).toHaveLength(0);
  });

  it('启用需逐项确认将读取的凭据路径', () => {
    const registry = createPluginRegistry();
    const declaredPath = valid.permissions.readablePaths[0] ?? '';
    registry.register(valid);
    expect(registry.enable('demo-subscription', { acknowledgedPaths: [] })).toBe(false);
    expect(registry.enable('demo-subscription', { acknowledgedPaths: [declaredPath] })).toBe(true);
    expect(registry.countEnabled()).toBe(1);
    expect(registry.disable('demo-subscription')).toBe(true);
    expect(registry.countEnabled()).toBe(0);
  });

  it('环回 / 私网 / 元数据地址不允许写进出站白名单', () => {
    for (const h of ['127.0.0.1', 'http://127.0.0.1:3425', '169.254.169.254', '10.0.0.5', 'foo.internal', 'localhost']) {
      expect(isForbiddenOutboundHost(h)).toBe(true);
    }
    const check = validateManifest({ ...valid, permissions: { ...valid.permissions, allowedOutboundHosts: ['127.0.0.1'] } });
    expect(check.ok).toBe(false);
  });

  it('声明读取系统凭据却未列路径 → 拒绝', () => {
    const check = validateManifest({
      ...valid,
      permissions: { ...valid.permissions, readablePaths: [], mayReadSystemCredentials: true },
    });
    expect(check.ok).toBe(false);
  });

  it('summaries 只返回状态与权限摘要，不含凭据值', () => {
    const registry = createPluginRegistry();
    registry.register(valid);
    const text = JSON.stringify(registry.summaries());
    expect(text).not.toMatch(/Bearer |refresh_token|cookie|sk-/i);
    expect(text).toContain('fingerprint');
  });
});
