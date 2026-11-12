/**
 * 目录拉取器（FR-27）：真正发起 HTTP 请求拿 `/v1/models`。
 *
 * ── 三条硬约束，每条都对应一种真实的踩坑方式 ──
 *
 * ① **目的地只派生自已校验的 base_url**，路径固定 `/v1/models`。
 *    这是 NFR-18 的实质要求。如果允许调用方另填 URL，前面所有
 *    SSRF 校验都白做 —— 因为攻击者只需要填一个"合法的 base_url"
 *    加一个"指向内网的目录 URL"。
 *
 * ② **超时 ≤ 5s、响应体有上限、逐条 schema 校验**。
 *    一个返回 500 MB 的上游能把进程 OOM；一个返回畸形 JSON 的
 *    上游能让目录表写进垃圾数据。
 *
 * ③ **失败保留上一版，绝不清空**。
 *    这是最容易做错的地方：自然的写法是"先删后插"，
 *    那样一次网络抖动就会把整个目录清空，
 *    使用者看到"模型全没了"，会以为是配置丢了。
 *
 * ── 为什么拉取不放在热路径 ──
 * NFR-19 明确要求插件初始化、凭据刷新、目录拉取不得进入推理请求热路径。
 * 一个慢的目录接口不该让聊天请求也变慢。所以这里是**独立函数**，
 * 由管理面手动触发或后台任务调度，绝不从 chat-routes 里调用。
 */
import { parseModelsPayload, CatalogParseError, assertCatalogPath } from './parse';

export interface FetchCatalogOptions {
  /** 已通过 NFR-13 双重校验的 base_url */
  baseUrl: string;
  /** bearer 或 x-api-key */
  authStyle: 'bearer' | 'x-api-key';
  secret: string;
  /** 超时（毫秒）。PRD 估算值 5s */
  timeoutMs?: number;
  /** 响应体上限 */
  maxBytes?: number;
  /** 注入点：测试用 */
  fetchImpl?: typeof fetch;
}

/**
 * 刷新失败的原因。
 *
 * `plugin_models_unavailable` 不在这个联合里 —— 它不是"拉取失败"，
 * 而是"根本不该走拉取"（D-45：插件账户的目录来自插件自己的模型表）。
 * 它定义在 `RefreshResult` 的错误码上，因为只有编排层能给出这个判断。
 */
export type CatalogFetchError =
  | 'bad_url'
  | 'timeout'
  | 'network'
  | 'http_error'
  | 'payload_too_large'
  | 'invalid_json'
  | 'schema_invalid'
  | 'empty_catalog'
  | 'invalid_catalog_path';

export interface CatalogFetchResult {
  ok: boolean;
  /** 成功时：去重后的模型 id 列表 */
  modelIds?: string[];
  /** 失败时的错误码。**必须明确**，否则"刷新失败"无从排查 */
  errorCode?: CatalogFetchError;
  /** 给人看的说明，不含密钥 */
  message?: string;
  latencyMs: number;
  /** 上游返回的 HTTP 状态（若已拿到响应） */
  httpStatus?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 拉取并校验目录。
 *
 * 返回结果对象而不是抛异常：失败是**正常业务分支**（上游可能临时挂了），
 * 用异常表达会让每个调用点都要 try/catch，且容易漏掉某个分支。
 */
export async function fetchModelCatalog(opts: FetchCatalogOptions): Promise<CatalogFetchResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;

  /* ── 构造 URL：路径固定，不接受外部指定 ── */
  let url: string;
  try {
    url = assertCatalogPath(opts.baseUrl);
  } catch (err) {
    return {
      ok: false,
      errorCode: 'invalid_catalog_path',
      message: (err as Error).message,
      latencyMs: Date.now() - started,
    };
  }

  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.authStyle === 'bearer') headers.authorization = `Bearer ${opts.secret}`;
  else headers['x-api-key'] = opts.secret;

  const doFetch = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
      /**
       * 不跟随重定向：3xx 到内网是 SSRF 的经典绕过。
       * 与 deliver 保持同一策略，避免两处行为不一致。
       */
      redirect: 'manual',
    });
  } catch (err) {
    const e = err as { name?: string };
    const isTimeout = e.name === 'TimeoutError' || e.name === 'AbortError';
    return {
      ok: false,
      errorCode: isTimeout ? 'timeout' : 'network',
      message: isTimeout
        ? `catalog fetch timeout after ${timeoutMs}ms`
        : 'catalog fetch network error',
      latencyMs: Date.now() - started,
    };
  }

  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      errorCode: 'http_error',
      httpStatus: res.status,
      message: `upstream returned redirect ${res.status}; redirects are not followed`,
      latencyMs: Date.now() - started,
    };
  }

  if (!res.ok) {
    /**
     * 读一下错误体但**不写入任何地方**：失败原因只用状态码表达。
     * 读正文是为了触发连接释放（不读会让 socket 挂着），
     * 且限制在 8KB，避免一个巨大的错误页把内存吃满。
     */
    await drainSafely(res, 8 * 1024);
    return {
      ok: false,
      errorCode: 'http_error',
      httpStatus: res.status,
      message: `upstream returned HTTP ${res.status}`,
      latencyMs: Date.now() - started,
    };
  }

  /* ── 读响应体，边读边计数（超限立刻中断，不是读完再判断）── */
  let text: string;
  try {
    text = await readCapped(res, maxBytes);
  } catch (err) {
    const code = (err as Error).message === 'too_large' ? 'payload_too_large' : 'network';
    return {
      ok: false,
      errorCode: code as CatalogFetchError,
      httpStatus: res.status,
      message: code === 'payload_too_large'
        ? `catalog payload exceeds ${maxBytes} bytes`
        : 'failed to read catalog response',
      latencyMs: Date.now() - started,
    };
  }

  /* ── 解析 + 逐条 schema 校验 ── */
  try {
    const modelIds = parseModelsPayload(text, maxBytes);
    return {
      ok: true,
      modelIds,
      latencyMs: Date.now() - started,
      httpStatus: res.status,
    };
  } catch (err) {
    if (err instanceof CatalogParseError) {
      return {
        ok: false,
        errorCode: err.code as CatalogFetchError,
        httpStatus: res.status,
        message: err.message,
        latencyMs: Date.now() - started,
      };
    }
    return {
      ok: false,
      errorCode: 'schema_invalid',
      httpStatus: res.status,
      message: (err as Error).message,
      latencyMs: Date.now() - started,
    };
  }
}

/**
 * 边读边计数。
 *
 * 与 `res.text()` 的区别：后者会先把整个响应读进内存，
 * 一个 500 MB 的响应在"读完再判断"时已经 OOM 了。
 * 这里超过上限立刻 cancel 掉 reader，不继续读。
 */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return await res.text();

  const chunks: Uint8Array[] = [];
  let total = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      // 立刻中断，不让它继续下载
      await reader.cancel().catch(() => { /* 取消失败不影响结论 */ });
      throw new Error('too_large');
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

/** 读掉一小段响应体以释放连接，失败无所谓 */
async function drainSafely(res: Response, maxBytes: number): Promise<void> {
  try {
    const reader = res.body?.getReader();
    if (!reader) return;
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* 忽略 */ });
        break;
      }
    }
  } catch {
    /* 释放连接失败不影响主流程 */
  }
}
