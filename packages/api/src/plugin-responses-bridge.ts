/**
 * Responses 通道的投递桥（D-58）。
 *
 * ── 它解决什么 ──
 * 数据面按 Chat Completions 组装请求、按 `chatcmpl` chunk 读流，而有些上游
 * （当前是 AStudio）只说 OpenAI **Responses**。两者请求体、响应体、流式
 * 事件名全都不同，直接发过去只会得到 400。
 *
 * ── 为什么包装在 fetch 层，而不是改协议枚举 ──
 * `ProtocolMode`（`openai_chat` / `anthropic_messages`）被账户表、候选展开、
 * 四条投递路径、目录刷新共同引用。为一个通道的 wire 差异去扩那个枚举，
 * 等于让"网关支持哪些协议"对所有人改变；而这里要表达的只是
 * "这本插件那家上游怎么说"，与 minimax 改写 header、catpaw 改签名同级 ——
 * 属于**通道自身特性**，包在 fetch 里最贴切，也最容易回退（关掉配置即恢复）。
 *
 * ── 它与已有一层的关系 ──
 * 调用顺序：`pluginFetchFor` → `bindPluginBaseUrl`（D-57，改 URL）
 *          → `bindResponsesChannel`（本文件，改 body / 响应形状）
 * 两层都只接受 string / URL 形态的入参；`Request` 一律透传（重建 Request
 * 会引入 body 流与 duplex 问题，收益不抵风险）。
 */
import type { RuntimeFetch } from '@airouter/plugins';
import {
  chatToResponsesRequest,
  responsesEventToChatChunks,
  responsesToChatResponse,
} from '@airouter/protocols';

/**
 * 把 `/chat/completions` 换成 `/responses`。
 *
 * 只动最后一段路径：baseURL 可能带前缀（`/model-gateway/v1`），换整条路径
 * 会把前缀丢掉。找不到该段时原样返回 —— 说明这条通道本来就不是 chat 端点，
 * 这时候改反而是错。
 */
export function toResponsesUrl(original: string): string {
  let url: URL;
  try {
    url = new URL(original);
  } catch {
    return original;
  }
  if (/\/chat\/completions\/?$/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/chat\/completions\/?$/, '/responses');
  }
  return url.toString();
}

/** 读 init / Request 里的 body 成字符串（两条来源都要，不可只看 init） */
async function bodyTextOf(init: RequestInit | undefined): Promise<string | null> {
  const b = init?.body;
  if (typeof b === 'string') return b;
  if (b === null || b === undefined) return null;
  /* Uint8Array / ArrayBuffer / Blob 都按字节读，不假设是字符串 */
  if (typeof Blob !== 'undefined' && b instanceof Blob) return b.text();
  if (b instanceof ArrayBuffer) return new TextDecoder().decode(b);
  if (ArrayBuffer.isView(b)) return new TextDecoder().decode(b as Uint8Array);
  return null;
}

/**
 * 非流式 Responses 响应 → chatcmpl。保留原状态码与关键头，
 * 只替换 body —— 状态码由上游决定（4xx/5xx 必须如实传出，
 * `deliver` 靠它判重试与熔断）。
 */
async function convertResponse(res: Response, model: string): Promise<Response> {
  if (!res.ok) return res;
  const type = res.headers.get('content-type') ?? '';
  /* 上游若已按 chat 回（说明这条通道其实支持 chat），原样放过 */
  if (!type.includes('application/json')) return res;
  let json: Record<string, unknown>;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    return res;
  }
  /* 已经是 chatcmpl 形状就不动，避免二次转换把结构搅乱 */
  if (Array.isArray(json.choices)) return jsonAsResponse(json, res);
  const converted = responsesToChatResponse(json, model);
  return jsonAsResponse(converted, res);
}

function jsonAsResponse(payload: unknown, origin: Response): Response {
  const headers = new Headers(origin.headers);
  headers.set('content-type', 'application/json; charset=utf-8');
  /* body 变了，长度必须重算；留着旧值会让客户端按错误长度截断 */
  headers.delete('content-length');
  return new Response(JSON.stringify(payload), { status: origin.status, headers });
}

/**
 * 流式：把 Responses 的命名事件流改写成 chatcmpl SSE。
 *
 * 逐行读、逐事件转：不把整条流攒进内存（agent 的长回答可以跑几分钟，
 * 攒起来会把 NFR 的响应限长和内存峰值一起打破）。
 *
 * `TextDecoder` 用 `{ stream: true }`：UTF-8 多字节字符可能被 chunk 边界
 * 切开，不 stream 解码会在中文回答里随机出现替换符。
 */
function convertStream(res: Response, model: string): Response {
  if (!res.body) return res;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const state = { id: `chatcmpl-${Date.now()}`, created: Math.floor(Date.now() / 1000), model, started: false };

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const reader = res.body!.getReader();
      let buffer = '';
      const enqueue = (obj: unknown) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };
      const flushLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) return;
        if (!trimmed.startsWith('data:')) return;
        const data = trimmed.slice(5).trim();
        if (!data || data === '[DONE]') return;
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(data) as Record<string, unknown>;
        } catch {
          /* 坏帧跳过而不是让整条流失败：上游偶尔发心跳式无效 data */
          return;
        }
        for (const chunk of responsesEventToChatChunks(event, state)) enqueue(chunk);
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          /* SSE 以空行分帧，但只按 \n 切行就够：data 行本身不含换行 */
          let idx = buffer.indexOf('\n');
          while (idx >= 0) {
            flushLine(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf('\n');
          }
        }
        if (buffer) flushLine(buffer);
        /* chat 客户端认 [DONE] 收尾；不发会让部分 SDK 一直等 */
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (err) {
        /**
         * 转换中途失败**不能**悄悄 close：那会让客户端把半截回答当完整。
         * 用 error 让上层流式路径按中断处理（可 fallback / 记失败）。
         */
        controller.error(err);
      } finally {
        reader.releaseLock();
      }
    },
  });

  const headers = new Headers(res.headers);
  headers.set('content-type', 'text/event-stream; charset=utf-8');
  headers.delete('content-length');
  return new Response(stream, { status: res.status, headers });
}

/**
 * 给一条通道套上 Responses 桥接。
 *
 * `model` 从请求体里取（转换后的响应要回填同一个 model 名，
 * 否则客户端按 model 分发的地方会错位）。
 */
export function bindResponsesChannel(fetchImpl: RuntimeFetch): RuntimeFetch {
  return async (input, init) => {
    if (typeof input !== 'string' && !(input instanceof URL)) {
      return fetchImpl(input, init);
    }
    const original = input.toString();
    const raw = await bodyTextOf(init);

    /* body 不是 JSON 对象时不做转换：转换需要结构化字段，硬转只会更错 */
    let chat: Record<string, unknown> | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          chat = parsed as Record<string, unknown>;
        }
      } catch {
        chat = null;
      }
    }
    if (!chat) {
      return fetchImpl(toResponsesUrl(original), init);
    }

    const { body, stream } = chatToResponsesRequest(chat);
    const model = typeof chat.model === 'string' ? chat.model : '';
    const nextHeaders = new Headers(init?.headers);
    nextHeaders.set('content-type', 'application/json');
    nextHeaders.delete('content-length');

    const res = await fetchImpl(toResponsesUrl(original), {
      ...(init ?? {}),
      headers: nextHeaders,
      body: JSON.stringify(body),
    } as RequestInit);

    return stream ? convertStream(res, model) : convertResponse(res, model);
  };
}
