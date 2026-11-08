/**
 * 密钥脱敏（FR-03 的"响应脱敏"部分，v2.4 起与"静态加密"解耦）。
 *
 * 背景：2026-11-06 需求方决定**不做静态加密**（单人自用，Windows 下无 OS keyring，
 * 自造加密只是"防了个寂寞"）。但**脱敏必须保留**，因为它防的是另一类泄漏：
 * 截图、导出备份、把报错贴给别人看、日志被 grep —— 这些在"自己用"时同样会发生。
 *
 * 本文件只依赖纯函数，不引入任何 workspace 包，保证 core 的零依赖约束。
 */

/**
 * 掩码规则：保留前缀与末 4 位，中间用 **** 代替。
 *
 * 为什么保留前缀：不同供应商的 Key 前缀不同（sk- / st- / my-），
 * 保留它才能一眼分清"这条是哪家的"，否则列表里全是 **** 无法辨认。
 *
 * 为什么只留末 4 位：这是业界通行做法（Stripe / GitHub 同款），
 * 4 位足以人工核对"是不是这一条"，又不足以重建密钥。
 */
export function maskSecret(secret: string): string {
  const s = secret.trim();
  if (!s) return '';
  // 太短的串没法既保留前缀又保留末 4 位，直接整体遮蔽
  if (s.length <= 8) return '****';

  const dashIdx = s.indexOf('-');
  // 形如 sk-airouter-xxxx 的两段前缀，保留到第二个连字符更可辨
  let prefixEnd = 0;
  if (dashIdx > 0 && dashIdx <= 4) {
    const second = s.indexOf('-', dashIdx + 1);
    prefixEnd = second > 0 && second <= 12 ? second + 1 : dashIdx + 1;
  }
  const prefix = s.slice(0, prefixEnd);
  const tail = s.slice(-4);
  return `${prefix}****${tail}`;
}

/**
 * 指纹：用于"同一个 Key 是否已登记过"的去重判断。
 *
 * 不需要密码学强度 —— 目的只是避免重复录入，不是防碰撞攻击。
 * 用 FNV-1a 64 位（拆成两个 32 位），输出稳定十六进制。
 * 刻意不用 bcrypt/argon2：那需要异步与原生依赖，而这里只做去重。
 */
export function fingerprintSecret(secret: string): string {
  const s = secret.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 16);
}

/** 已知的密钥字样前缀，用于在任意文本中定位泄漏 */
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/g, // OpenAI 风格
  /\bst-[A-Za-z0-9_-]{12,}/g, // SenseTime 风格
  /\bmy-[A-Za-z0-9_-]{12,}/g, // MoYi 风格
  /\bBearer\s+[A-Za-z0-9._-]{16,}/g, // 误把 Authorization 头写进日志
  /\bx-api-key["'\s:]+[A-Za-z0-9._-]{16,}/gi, // 误把 Anthropic 头写进日志
];

export const REDACTED = '[REDACTED]';

/**
 * 文本级脱敏：用于日志、导出、错误体等"不该出现明文"的地方。
 *
 * 注意这是**兜底**，不是主要防线：主要防线是根本不把密钥放进这些结构
 * （见 FR-03「响应字段白名单」）。兜底存在的理由是真实事故里
 * 泄漏几乎总是从"某个没想到的字符串拼接"开始。
 */
export function redactText(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, REDACTED);
  }
  return out;
}

/**
 * 对象深脱敏：递归替换所有命中密钥模式的值。
 * 返回新对象，不修改入参（避免"脱敏后原对象还被别处用着"的隐患）。
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // 键名本身也可能泄漏（如 { "sk-xxx": ... }），一并处理
      out[redactText(k)] = redactDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * 检测文本里是否还残留明文密钥。
 * 用于测试断言与 CI：拿到 true 就应该失败，而不是"警告一下"。
 */
export function containsPlaintextSecret(text: string): boolean {
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) return true;
  }
  return false;
}
