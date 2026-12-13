// 核心消息的公共小件：类别、token 计数、ref 查询。
//
// 核心消息（CoreMessage）是与线协议无关的最小单位，一条线协议消息的一个块对应一条：
//   { id, role: "user"|"assistant"|"system", contentType, text, toolName?, toolCallId? }
//   contentType: "text" | "tool-call" | "tool-result" | "reasoning" | "opaque"
//   opaque = 图片、文档等没有可读文本的块（折叠会永久丢内容，所以从不折叠）
// 合成消息（摘要、nudge）带 synthetic 字段，只存在于发给模型的视图里。

import { estimateTokens } from "./switchman.tokens.js";
import { BLOCKED_REF } from "./switchman.acp.refs.js";

export function tokenKindOf(m) {
  if (m.contentType === "tool-result") return "tool";
  if (m.contentType === "reasoning") return "thinking";
  return "text";
}

/** 一条核心消息的 token 估算（不含 ref 标签） */
export function countMessageTokens(m) {
  return estimateTokens(m.text || "", tokenKindOf(m));
}

/** 一组核心消息的 token 估算 */
export function countMessagesTokens(list) {
  let t = 0;
  for (let i = 0; i < list.length; i++) t += countMessageTokens(list[i]);
  return t;
}

export function isSynthetic(m) {
  return !!m.synthetic;
}

/** 消息的 ref：mNNNNN、"BLOCKED" 或 undefined（尚未分配） */
export function refOf(state, m) {
  return state.messageRefs.byRaw[m.id];
}

/** 消息的数字 ref；固定不动或未分配的返回 null */
export function numericRefOf(state, m) {
  const r = refOf(state, m);
  return r && r !== BLOCKED_REF ? r : null;
}

/** 这条消息是否在结构上不允许折叠：system、不透明内容、元工具调用（由调用方判定） */
export function isUnfoldableCore(m, metaToolNames) {
  if (m.role === "system") return true;
  if (m.contentType === "opaque") return true;
  // compress 这类元工具的调用与结果：它们记录的是压缩这件事本身，由专门的逻辑处理
  if (metaToolNames && metaToolNames.size > 0) {
    const name = m.toolName;
    if (typeof name === "string" && name !== "" && metaToolNames.has(name)) return true;
  }
  return false;
}
