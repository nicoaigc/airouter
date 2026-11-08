import { randomUUID } from 'node:crypto';

/** M0：每请求 trace_id（NFR-09）；M1 起接入 AsyncLocalStorage 贯穿异步链路。 */
const ids = new WeakMap<object, string>();

export function traceIdFor(req: object): string {
  const existing = ids.get(req);
  if (existing) return existing;
  const id = randomUUID();
  ids.set(req, id);
  return id;
}
