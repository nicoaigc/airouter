import { pluginManifestSchema, type PluginManifest } from '@airouter/contracts';
import { createHash } from 'node:crypto';
import { isForbiddenOutboundHost } from './outbound-host';

export { isForbiddenOutboundHost } from './outbound-host';

export type ManifestCheck =
  | { ok: true; manifest: PluginManifest }
  | { ok: false; reason: string };

export function validateManifest(raw: unknown): ManifestCheck {
  const parsed = pluginManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'schema:' + parsed.error.issues
        .map((i) => `${i.path.join('.') || '(root)'}=${i.code}`)
        .join(','),
    };
  }
  const manifest = parsed.data;
  if (manifest.permissions.mayReadSystemCredentials && manifest.permissions.readablePaths.length === 0) {
    return { ok: false, reason: 'credential_read_without_path_declaration' };
  }
  for (const host of manifest.permissions.allowedOutboundHosts) {
    if (isForbiddenOutboundHost(host)) return { ok: false, reason: `forbidden_outbound_host:${host}` };
  }
  return { ok: true, manifest };
}

export interface PluginSummary {
  id: string;
  version: string;
  enabled: boolean;
  protocols: string[];
  permissions: {
    readablePaths: string[];
    allowedOutboundHosts: string[];
    mayDecryptSecrets: boolean;
    mayReadSystemCredentials: boolean;
  };
  fingerprint: string | null;
  autoDiscovery: false;
}

interface PluginRecord {
  manifest: PluginManifest;
  enabled: boolean;
  fingerprint: string | null;
  enabledAt: Date | null;
}

export interface EnableAuthorization {
  acknowledgedPaths: string[];
}

export class PluginRegistry {
  private records = new Map<string, PluginRecord>();

  /** 校验失败即拒绝加载，不降级放行；默认 enabled=false。 */
  register(raw: unknown, report: (reason: string) => void = () => {}): boolean {
    const check = validateManifest(raw);
    if (!check.ok) {
      report(`plugin_manifest_invalid ${check.reason}`);
      return false;
    }
    const manifest = check.manifest;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(manifest))
      .digest('hex')
      .slice(0, 16);
    this.records.set(manifest.id, { manifest, enabled: false, fingerprint, enabledAt: null });
    return true;
  }

  /** 启用必须显式授权，并逐项确认将读取的本机凭据路径（FR-23 / Q-18）。 */
  enable(id: string, authorization: EnableAuthorization): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    const declared = rec.manifest.permissions.readablePaths;
    const acknowledged = authorization.acknowledgedPaths;
    // 声明了要读取的路径，就必须逐项确认；多确认未声明路径不作数（按集合包含判断）。
    if (declared.length > 0 && !declared.every((p) => acknowledged.includes(p))) return false;
    // 声明读取系统凭据却没有列出任何路径，属清单自身矛盾，拒绝启用（与注册期校验对齐）。
    if (rec.manifest.permissions.mayReadSystemCredentials && declared.length === 0) return false;
    rec.enabled = true;
    rec.enabledAt = new Date();
    return true;
  }

  disable(id: string): boolean {
    const rec = this.records.get(id);
    if (!rec) return false;
    rec.enabled = false;
    rec.enabledAt = null;
    return true;
  }

  enabledPlugins(): PluginManifest[] {
    return [...this.records.values()].filter((r) => r.enabled).map((r) => r.manifest);
  }

  countEnabled(): number {
    return this.enabledPlugins().length;
  }

  summaries(): PluginSummary[] {
    return [...this.records.values()].map((r) => ({
      id: r.manifest.id,
      version: r.manifest.version,
      enabled: r.enabled,
      protocols: [...r.manifest.protocols],
      permissions: {
        readablePaths: [...r.manifest.permissions.readablePaths],
        allowedOutboundHosts: [...r.manifest.permissions.allowedOutboundHosts],
        mayDecryptSecrets: r.manifest.permissions.mayDecryptSecrets,
        mayReadSystemCredentials: r.manifest.permissions.mayReadSystemCredentials,
      },
      fingerprint: r.fingerprint,
      autoDiscovery: false,
    }));
  }
}

export function createPluginRegistry(): PluginRegistry {
  return new PluginRegistry();
}
