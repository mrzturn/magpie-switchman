// 摘要压缩的协议分派：网关只跟这一个模块打交道，不必知道各协议的字段形状。
//
// 每个协议提供四样东西：
//   toCore(body)                      请求体 → { cores, slots }
//   applyView(body, cores, slots, view, extra) → 新的请求体
//   toolNames(body)                   请求里声明的工具名
//   usage(resp)                       装配好的响应 → { input, output } | null
// 内核本身（processTurn / applyCompression / …）与协议无关，对四个协议是同一份代码。

import { anthropicToCore, applyView as anthropicApplyView, usageOfResponse } from "./switchman.acp.anthropic.js";
import { findAcpTools } from "./switchman.acp.tools.js";
import { chatToCore, chatApplyView, chatToolNames, chatUsage } from "./switchman.acp.chat.js";
import { responsesToCore, responsesApplyView, responsesToolNames, responsesUsage } from "./switchman.acp.responses.js";
import { googleToCore, googleApplyView, googleToolNames, googleUsage } from "./switchman.acp.google.js";

const ADAPTERS = {
  anthropic: { toCore: anthropicToCore, applyView: anthropicApplyView, toolNames: (body) => (Array.isArray(body.tools) ? body.tools : []).map((t) => t && t.name), usage: usageOfResponse, count: (b) => (Array.isArray(b.messages) ? b.messages.length : 0) },
  chat: { toCore: chatToCore, applyView: chatApplyView, toolNames: chatToolNames, usage: chatUsage, count: (b) => (Array.isArray(b.messages) ? b.messages.length : 0) },
  responses: { toCore: responsesToCore, applyView: responsesApplyView, toolNames: responsesToolNames, usage: responsesUsage, count: (b) => (Array.isArray(b.input) ? b.input.length : 0) },
  gemini: { toCore: googleToCore, applyView: googleApplyView, toolNames: googleToolNames, usage: googleUsage, count: (b) => (Array.isArray(b.contents) ? b.contents.length : 0) },
};

export const SUMMARY_PROTOCOLS = Object.keys(ADAPTERS);

/** 这个协议是否支持摘要压缩 */
export function supportsProtocol(protocol) {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, protocol);
}

/** 请求里声明的工具中属于本内核的那几个：{ compress, decompress, search_context, acp_status }（没有的为 null） */
export function acpToolsOf(protocol, body) {
  const a = ADAPTERS[protocol];
  if (!a) return { compress: null, decompress: null, search_context: null, acp_status: null };
  return findAcpTools(a.toolNames(body).map((name) => ({ name })));
}

export function toCore(protocol, body) {
  return ADAPTERS[protocol].toCore(body);
}

export function applyViewOf(protocol, body, cores, slots, view, extra) {
  return ADAPTERS[protocol].applyView(body, cores, slots, view, extra);
}

export function usageOf(protocol, resp) {
  const a = ADAPTERS[protocol];
  try {
    return a ? a.usage(resp) : null;
  } catch (e) {
    return null;
  }
}

/** 改写后请求体里的消息 / 条目数量（日志统计用） */
export function messageCountOf(protocol, body) {
  const a = ADAPTERS[protocol];
  return a && body && typeof body === "object" ? a.count(body) : 0;
}
