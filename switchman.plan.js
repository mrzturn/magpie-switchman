// 请求级入口：把「选协议 → 扫描 → 算计划」串起来，并给出中间件与钩子共用的大门判定。
// 同步中间件和 Bun 钩子都必须走同一套判定，两边看到的才是同一批要折的单元。

import { pickAdapter, maxOutputTokensOf } from "./switchman.proto.js";
import { planFold } from "./switchman.kernel.js";

/**
 * 这个请求该不该处理。返回实际采用的协议名；不在职责范围内返回 null。
 * o 是 resolveOptions 的结果，agent 是 magpie 给的 ctx.agent。
 */
export function scopeFor(o, protocol, agent) {
  if (o.mode === "off") return null;
  if (o.agents.length > 0) {
    const a = String(agent === undefined || agent === null ? "" : agent).toLowerCase();
    if (o.agents.indexOf(a) < 0) return null;
  }
  return typeof protocol === "string" ? protocol : null;
}

/**
 * 对一个请求体算出折叠计划。不认识的请求形态、空的会话、不在允许协议内的，都返回 null
 * ——调用方据此原样放行，一个字节都不动。
 */
export function planRequest(body, protocol, model, o) {
  const adapter = pickAdapter(body, protocol);
  if (!adapter || o.protocols.indexOf(adapter.protocol) < 0) return null;
  const scan = adapter.scan(body, o);
  if (!scan || !(scan.rows > 0)) return null;
  const plan = planFold(scan, o, model, maxOutputTokensOf(body, adapter.protocol));
  plan.protocol = adapter.protocol;
  return plan;
}
