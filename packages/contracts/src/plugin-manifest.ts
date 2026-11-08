import { z } from 'zod';

/** FR-23：permissions 为必填，缺字段即拒绝加载，不降级放行。 */
export const pluginPermissionSchema = z.object({
  readablePaths: z.array(z.string().min(1)).default([]),
  allowedOutboundHosts: z.array(z.string().min(1)).default([]),
  mayDecryptSecrets: z.boolean().default(false),
  mayReadSystemCredentials: z.boolean().default(false),
});

export const pluginProtocolSchema = z.enum(['openai_chat', 'anthropic_messages']);

/**
 * 订阅型插件的声明式配置（FR-24）。
 *
 * 为什么放在清单里而不是让插件带代码：清单是使用者启用前能**读**的东西。
 * "它会读哪个文件、发到哪个域名"必须能被一眼看清 ——
 * 让插件用代码自己拼，等于要求使用者去审计代码才能放心启用。
 */
export const subscriptionConfigSchema = z.object({
  credentialPath: z.string().min(1),
  credentialSource: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('raw_text') }),
    z.object({ kind: z.literal('json_field'), fieldPath: z.string().min(1) }),
  ]),
  baseUrl: z.string().url(),
  protocol: pluginProtocolSchema,
  authStyle: z.enum(['bearer', 'x-api-key']),
  models: z.array(z.object({
    id: z.string().min(1),
    displayName: z.string().optional(),
  })).min(1),
});

export const pluginManifestSchema = z.object({
  id: z.string().min(1),
  version: z.string().min(1),
  permissions: pluginPermissionSchema,
  protocols: z.array(pluginProtocolSchema).min(1),
  description: z.string().optional(),
  /**
   * 订阅配置。**必须显式声明在这个 schema 里** ——
   * zod 默认会剥掉未声明的字段，踩过一次：
   * 清单 JSON 里有 `subscription`，但 parse 之后它消失了，
   * 于是"配置明明写了却报配置缺失"。
   *
   * 这个坑很隐蔽，因为 parse 本身成功（`ok: true`），
   * 只是数据被静默裁剪 —— 正是那种"看起来对但行为不对"的 bug。
   */
  subscription: subscriptionConfigSchema.optional(),
});

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginPermissions = z.infer<typeof pluginPermissionSchema>;
