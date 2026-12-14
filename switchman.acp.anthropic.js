// Anthropic Messages 线协议适配：请求体 ↔ 核心消息，以及把视图写回请求体。
//
// 网关这一侧只动「发给模型的视图」，客户端的会话记录一个字节都不改。
//
// 拆分：一条线协议消息的每个块对应一条核心消息；消息 id 由内容哈希得出（同一内容每次得到同一 id），
// 重复内容按出现次序加序号。thinking 块的 id 用签名 + 文本，redacted_thinking 用密文。
// 不透明块（图片、文档、服务端工具块）与含不透明内容的 tool_result 是 "opaque"，从不折叠。
//
// 重建：视图里相邻、且属于同一条原始消息的块重新组成一条消息（保留原消息对象的其它字段，
// 包括客户端打的 cache_control）；没动过的消息原样保留。摘要与 nudge 是合成的 user 内容，
// 并入相邻的 user 消息（拼装流程与其余协议共用，见 switchman.acp.wire.js）。
// 角色必须交替（同 bili 的 coreToAnthropic：同侧的核心消息并成一条）。

import { hash64 } from "./switchman.hash.js";
import { assemble, textOf } from "./switchman.acp.wire.js";

function coreId(seed, seen) {
  const base = "h_" + hash64(seed);
  const n = seen.get(base) || 0;
  seen.set(base, n + 1);
  return n === 0 ? base : base + "_" + n;
}

function isTextOnly(blocks) {
  for (let i = 0; i < blocks.length; i++) if (!blocks[i] || blocks[i].type !== "text" || typeof blocks[i].text !== "string") return false;
  return true;
}

/**
 * 请求体 → 核心消息。返回 { cores, slots }：slots[i] = { msg: 消息下标, block: 块下标（-1 表示 content 是字符串）}
 */
export function anthropicToCore(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const seen = new Map();
  const callNames = new Map();
  for (let mi = 0; mi < messages.length; mi++) {
    const c = messages[mi] && messages[mi].content;
    if (!Array.isArray(c)) continue;
    for (const blk of c) if (blk && blk.type === "tool_use" && typeof blk.id === "string") callNames.set(blk.id, typeof blk.name === "string" ? blk.name : "");
  }
  const cores = [];
  const slots = [];
  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const c = m.content;
    if (typeof c === "string") {
      cores.push({ id: coreId(role + "|text|||" + c, seen), role, contentType: "text", text: c });
      slots.push({ msg: mi, block: -1 });
      continue;
    }
    if (!Array.isArray(c)) continue;
    for (let bi = 0; bi < c.length; bi++) {
      const blk = c[bi];
      if (!blk || typeof blk !== "object") continue;
      if (blk.type === "text") {
        const text = typeof blk.text === "string" ? blk.text : "";
        cores.push({ id: coreId(role + "|text|||" + text, seen), role, contentType: "text", text });
      } else if (blk.type === "thinking" || blk.type === "redacted_thinking") {
        const text = blk.type === "thinking" && typeof blk.thinking === "string" ? blk.thinking : "";
        const sig = typeof blk.signature === "string" ? blk.signature : typeof blk.data === "string" ? blk.data : "";
        cores.push({ id: coreId(role + "|reasoning|||" + sig + "|" + text, seen), role, contentType: "reasoning", text });
      } else if (blk.type === "tool_use") {
        const name = typeof blk.name === "string" ? blk.name : "";
        const input = blk.input && typeof blk.input === "object" ? blk.input : {};
        cores.push({
          id: coreId(role + "|tool-call|" + (typeof blk.id === "string" ? blk.id : "") + "|" + name + "|" + JSON.stringify(input), seen),
          role,
          contentType: "tool-call",
          toolName: name,
          toolCallId: typeof blk.id === "string" ? blk.id : "",
          text: JSON.stringify(input),
          input,
        });
      } else if (blk.type === "tool_result") {
        const rc = blk.content;
        let text = "";
        let opaque = false;
        if (typeof rc === "string") text = rc;
        else if (Array.isArray(rc)) {
          if (rc.length === 0 || isTextOnly(rc)) text = rc.map((b) => b.text).join("\n");
          else opaque = true; // 带图片/文档的结果：折了会丢内容
        } else if (rc !== undefined && rc !== null) opaque = true;
        const callId = typeof blk.tool_use_id === "string" ? blk.tool_use_id : "";
        cores.push(
          opaque
            ? { id: coreId(role + "|opaque|tool_result|" + callId + "|" + JSON.stringify(rc), seen), role, contentType: "opaque", text: "", toolCallId: callId, toolName: callNames.get(callId) || "", opaque: "tool_result" }
            : { id: coreId(role + "|tool-result|" + callId + "|" + callNames.get(callId) + "|" + text, seen), role, contentType: "tool-result", toolCallId: callId, toolName: callNames.get(callId) || "", text },
        );
      } else {
        cores.push({ id: coreId(role + "|opaque|" + blk.type + "|" + JSON.stringify(blk), seen), role, contentType: "opaque", text: "", opaque: blk.type });
      }
      slots.push({ msg: mi, block: bi });
    }
  }
  return { cores, slots };
}

/** 请求体声明的工具里名字以 name 结尾的那个（compress 这类工具在 ZCode 里带 mcp__ 前缀） */
export function findTool(body, name) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  for (let i = 0; i < tools.length; i++) {
    const n = tools[i] && tools[i].name;
    if (typeof n === "string" && (n === name || n.slice(-(name.length + 2)) === "__" + name)) return n;
  }
  return null;
}

/**
 * 把视图写回请求体（不改入参：返回新的 body）。
 * view 是 processTurn 输出的核心消息列表；extra: { systemText, nudgeText }
 * 拼装流程与其余协议共用（switchman.acp.wire.js 的 assemble），这里只描述 Anthropic 的读写方式。
 */
export function applyView(body, cores, slots, view, extra) {
  const blocksOf = (m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);
  const out = assemble(body, cores, slots, view, extra, {
    role: (m) => (m.role === "assistant" ? "assistant" : "user"),
    strict: true, // Anthropic 要求角色交替
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.messages,
    commit: (o, list) => {
      o.messages = list;
    },
    applyItem: (m, slot, item) => {
      if (slot.block < 0) {
        // content 是字符串
        m.content = textOf(item);
        return;
      }
      const blk = m.content[slot.block];
      if (!blk) return;
      if (blk.type === "text") blk.text = textOf(item);
      else if (blk.type === "tool_result") {
        if (Array.isArray(blk.content)) {
          // 结果是文本块数组：标签写进第一个文本块，块结构（含 cache_control）原样保留；没加标签就不必动
          if (!item.tag) return;
          const first = blk.content.find((x) => x && x.type === "text");
          if (first) first.text = item.tag + first.text;
          else blk.content = textOf(item);
        } else blk.content = textOf(item);
      } else if (blk.type === "tool_use" && item.inputOverride) blk.input = item.inputOverride;
    },
    keepMessage: (m, keptList) => {
      // content 是字符串：没被加标签就原样返回（请求体逐字节稳定）
      if (typeof m.content === "string") return keptList.length === 1 && !keptList[0].item.tag ? m : Object.assign({}, m, { content: textOf(keptList[0].item) });
      // 这条消息里留下来的块，按原顺序；块对象不复制，客户端打的 cache_control 原位保留
      const blocks = [];
      for (const it of keptList) if (m.content[it.slot.block]) blocks.push(m.content[it.slot.block]);
      return Object.assign({}, m, { content: blocks });
    },
    mergeUser: (prev, msg) => {
      const a = blocksOf(prev);
      const b = blocksOf(msg);
      // 新模型要求 user 消息里的 tool_result 块排在其它块之前。并进来的若是纯文本（摘要 / nudge），
      // 而后面这条 user 消息带着工具结果，就让文本排在结果之后
      const results = b.filter((x) => x.type === "tool_result");
      const rest = b.filter((x) => x.type !== "tool_result");
      prev.content = results.length > 0 && a.every((x) => x.type === "text") ? results.concat(a, rest) : a.concat(b);
    },
    synthesized: (text) => ({ role: "user", content: [{ type: "text", text }] }),
    filler: () => ({ role: "user", content: [{ type: "text", text: "[…]" }] }),
  });

  if (extra && typeof extra.systemText === "string" && extra.systemText !== "") {
    if (typeof out.system === "string") out.system = [{ type: "text", text: out.system }, { type: "text", text: extra.systemText }];
    else if (Array.isArray(out.system)) out.system = out.system.concat([{ type: "text", text: extra.systemText }]);
    else out.system = [{ type: "text", text: extra.systemText }];
  }
  // 强制折叠升级：在未开启 extended thinking 时，协议级锁定 tool_choice 到 compress（Anthropic 禁止 thinking 与强制 tool_choice 同时启用）
  if (extra && typeof extra.forceToolName === "string" && extra.forceToolName !== "") {
    const thinkingEnabled = !!(out.thinking && typeof out.thinking === "object" && out.thinking.type !== "disabled");
    if (!thinkingEnabled) out.tool_choice = { type: "tool", name: extra.forceToolName };
  }
  return out;
}

/** 从装配好的响应里取 usage（网关在 onResponse 里用）。
 * Anthropic：input_tokens 不含缓存部分，要加上 cache_read / cache_creation。 */
export function usageOfResponse(resp) {
  if (!resp || typeof resp !== "object") return null;
  const u = resp.usage;
  if (!u || typeof u !== "object") return null;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  let input = 0;
  if (typeof u.prompt_tokens === "number") input = num(u.prompt_tokens);
  else if (typeof u.cache_read_input_tokens === "number" || typeof u.cache_creation_input_tokens === "number") {
    input = num(u.input_tokens) + num(u.cache_read_input_tokens) + num(u.cache_creation_input_tokens);
  } else input = num(u.input_tokens) + num(u.cached_tokens) * 0 + num(u.promptTokenCount || 0);
  const output = num(u.output_tokens) + num(u.completion_tokens) + num(u.candidatesTokenCount);
  return input > 0 ? { input, output } : null;
}
