// 协议适配器的选择：magpie 在 ctx.protocol 里告诉中间件这是什么协议
// （anthropic / chat / responses / gemini），这里再按请求体的形态核对一次。

import { matchesAnthropic, scanAnthropic } from "./switchman.proto.anthropic.js";
import { matchesChat, scanChat } from "./switchman.proto.chat.js";
import { matchesResponses, scanResponses } from "./switchman.proto.responses.js";
import { matchesGoogle, scanGoogle } from "./switchman.proto.google.js";

const ADAPTERS = {
  anthropic: { protocol: "anthropic", matches: matchesAnthropic, scan: scanAnthropic },
  chat: { protocol: "chat", matches: matchesChat, scan: scanChat },
  responses: { protocol: "responses", matches: matchesResponses, scan: scanResponses },
  gemini: { protocol: "gemini", matches: matchesGoogle, scan: scanGoogle },
};

/**
 * 只看请求体形态判断协议（口径同 bili 的 detectWireFormat）。
 * Anthropic 与 Chat 都用 messages：有 system 字段或 Anthropic 特有的块才是 anthropic，
 * 否则留给调用方按 ctx.protocol 决定。
 */
export function detectProtocol(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Array.isArray(body.contents)) return "gemini";
  if (Array.isArray(body.input)) return "responses";
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  if (body.system !== undefined || body.anthropic_version !== undefined) return "anthropic";
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== "object") continue;
    const c = m.content;
    if (Array.isArray(c)) {
      for (let b = 0; b < c.length; b++) {
        const blk = c[b];
        if (!blk || typeof blk !== "object" || typeof blk.type !== "string") continue;
        if (blk.type === "tool_use" || blk.type === "tool_result" || blk.type === "thinking") return "anthropic";
        if (blk.type === "text" && blk.cache_control !== undefined) return "anthropic";
      }
    }
    if (Array.isArray(m.tool_calls) || m.role === "tool" || m.role === "system" || m.role === "developer") return "chat";
  }
  return null;
}

/**
 * 选适配器：先信 magpie 给的协议名；它与请求体形态对不上（或根本不认识）时按形态兜底；
 * 都对不上返回 null——这种请求原样放行，一个字节都不动。
 */
export function pickAdapter(body, protocol) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof protocol === "string" && Object.prototype.hasOwnProperty.call(ADAPTERS, protocol)) {
    const a = ADAPTERS[protocol];
    if (a.matches(body)) return a;
  }
  const shape = detectProtocol(body);
  return shape ? ADAPTERS[shape] : null;
}

/** 请求自己声明的输出上限（max tokens）；没声明返回 0 */
export function maxOutputTokensOf(body, protocol) {
  let v;
  if (protocol === "anthropic") {
    v = body.max_tokens;
  } else if (protocol === "responses") {
    v = body.max_output_tokens;
  } else if (protocol === "gemini") {
    const gc = body.generationConfig !== undefined ? body.generationConfig : body.generation_config;
    v = gc ? gc.maxOutputTokens : undefined;
  } else {
    v = body.max_completion_tokens !== undefined ? body.max_completion_tokens : body.max_tokens;
  }
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return isFinite(n) && n > 0 ? n : 0;
}
