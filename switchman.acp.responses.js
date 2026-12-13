// OpenAI Responses 协议的摘要适配：请求体 ↔ 核心消息，以及把视图写回请求体。
//
// input[] 是条目列表，按「形状」识别（与占位符折叠的口径一致）：
//   type: "message"                    content 是字符串或零件数组（input_text / output_text 是正文）
//   带 call_id + arguments / input     工具调用
//   带 call_id + output                工具结果（字符串或零件数组）
//   其它（reasoning、服务端工具条目）  不透明，只计 token
// 槽位 { msg, part }：part ≥ 0 是 content / output 零件的下标；-1 是工具调用；-3 是整个条目的文本。

import { assemble, makeIdFactory, parseCallArgs, textOf } from "./switchman.acp.wire.js";

const TEXT_TYPES = new Set(["input_text", "output_text", "text", "summary_text"]);

/** content / output 统一成零件数组 */
function partsOf(value) {
  if (typeof value === "string") return [{ type: "output_text", text: value }];
  return Array.isArray(value) ? value : [];
}

const isCall = (it) => typeof it.arguments === "string" || typeof it.input === "string" || (it.arguments !== null && typeof it.arguments === "object");
const itemRole = (it) => (it.role === "assistant" ? "assistant" : it.role === "system" || it.role === "developer" ? "system" : "user");

export function responsesToCore(body) {
  const items = Array.isArray(body.input) ? body.input : [];
  const id = makeIdFactory();
  const calls = new Map();
  for (const it of items) if (it && typeof it === "object" && isCall(it)) calls.set(it.call_id, typeof it.name === "string" ? it.name : "");
  const cores = [];
  const slots = [];
  const add = (core, msg, part) => {
    cores.push(core);
    slots.push({ msg, part });
  };
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    // input 里直接放的一段文本：当作一条 user 文本
    if (typeof it === "string") {
      add({ id: id("user|text|" + it), role: "user", contentType: "text", text: it }, i, -3);
      continue;
    }
    if (!it || typeof it !== "object") continue;
    if (it.type === "message") {
      const role = itemRole(it);
      if (typeof it.content === "string") {
        add({ id: id(role + "|text|" + it.content), role, contentType: "text", text: it.content }, i, -3);
        continue;
      }
      const parts = Array.isArray(it.content) ? it.content : [];
      for (let k = 0; k < parts.length; k++) {
        const b = parts[k];
        if (!b || typeof b !== "object") continue;
        if (TEXT_TYPES.has(b.type) && typeof b.text === "string") add({ id: id(role + "|text|" + b.text), role, contentType: "text", text: b.text }, i, k);
        else add({ id: id(role + "|opaque|" + JSON.stringify(b)), role, contentType: "opaque", text: "", opaque: b.type }, i, k);
      }
      continue;
    }
    const callId = typeof it.call_id === "string" ? it.call_id : "";
    if (callId === "") {
      add({ id: id("assistant|opaque|" + JSON.stringify(it)), role: "assistant", contentType: "opaque", text: "", opaque: it.type }, i, -4);
      continue;
    }
    if (isCall(it)) {
      const name = typeof it.name === "string" ? it.name : "";
      const args = it.arguments !== undefined ? it.arguments : it.input;
      const text = typeof args === "string" ? args : JSON.stringify(args);
      add(
        {
          id: id("assistant|tool-call|" + callId + "|" + name + "|" + text),
          role: "assistant",
          contentType: "tool-call",
          toolName: name,
          toolCallId: callId,
          text,
          input: parseCallArgs(args),
        },
        i,
        -1,
      );
      continue;
    }
    // 结果条目
    const name = calls.get(callId) || "";
    const parts = partsOf(it.output);
    for (let k = 0; k < parts.length; k++) {
      const b = parts[k];
      const text = b && typeof b === "object" && typeof b.text === "string" ? b.text : typeof b === "string" ? b : "";
      const opaque = b && typeof b === "object" && !TEXT_TYPES.has(b.type) ? b.type : undefined;
      add(
        opaque
          ? { id: id("user|opaque-result|" + callId + "|" + JSON.stringify(b)), role: "user", contentType: "opaque", text: "", opaque, toolCallId: callId, toolName: name }
          : { id: id("user|tool-result|" + callId + "|" + name + "|" + text), role: "user", contentType: "tool-result", toolCallId: callId, toolName: name, text },
        i,
        k,
      );
    }
  }
  return { cores, slots };
}

/** 声明的工具名：tools[].name，或扁平写法 tools[].type === "function" 时同一层上的 name */
export function responsesToolNames(body) {
  const names = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t && typeof t.name === "string") names.push(t.name);
  }
  return names;
}

export function responsesApplyView(body, cores, slots, view, extra) {
  const out = assemble(body, cores, slots, view, extra, {
    role: (it) => (it && it.type === "message" ? itemRole(it) : "user"),
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.input,
    commit: (o, list) => {
      o.input = list;
    },
    applyItem: (it, slot, item) => {
      if (slot.part === -1) {
        // 工具调用：参数换成指针，保持原来的参数写法
        if (!item.inputOverride) return;
        if (typeof it.arguments === "string") it.arguments = JSON.stringify(item.inputOverride);
        else if (typeof it.input === "string") it.input = JSON.stringify(item.inputOverride);
        else it.arguments = item.inputOverride;
        return;
      }
      if (slot.part < 0) return;
      if (it.type === "message") {
        const b = Array.isArray(it.content) ? it.content[slot.part] : undefined;
        if (b && typeof b.text === "string") b.text = textOf(item);
        return;
      }
      const b = partsOf(it.output)[slot.part];
      if (b && typeof b === "object" && typeof b.text === "string") b.text = textOf(item);
    },
    keepMessage: (it, keptList) => {
      // 整条目的文本（字符串 content / input 里的一段字符串）：没被改写就原样返回
      if (keptList.every((k) => k.slot.part === -3)) {
        return keptList.length === 1 && !keptList[0].item.tag && keptList[0].item.text === keptList[0].item.text && sameWhole(it, keptList[0].item) ? it : wholeItem(it, textOf(keptList[0].item));
      }
      // 零件数组：留下视图里还在的零件，其余不透明零件原样保留
      const isMessage = it.type === "message";
      const parts = isMessage ? (Array.isArray(it.content) ? it.content : []) : partsOf(it.output);
      const keep = new Set(keptList.map((k) => k.slot.part));
      const content = parts.filter((b, i) => keep.has(i) || !(b && typeof b === "object" && (TEXT_TYPES.has(b.type) || typeof b.text === "string")));
      return Object.assign({}, it, isMessage ? { content } : { output: typeof it.output === "string" ? content.map((b) => b.text).join("\n") : content });
    },
    mergeUser: (prev, msg) => {
      const toParts = (m) => (typeof m.content === "string" ? [{ type: "input_text", text: m.content }] : Array.isArray(m.content) ? m.content : []);
      // 前一条不是 message 条目（比如工具结果）时，把摘要并进一条新的 message 条目
      if (prev.type !== "message") {
        prev.type = "message";
        prev.role = "user";
        delete prev.output;
        delete prev.call_id;
        prev.content = toParts(msg);
        return;
      }
      const a = toParts(prev);
      prev.content = a.concat(toParts(msg));
      if (prev.role !== "user" && prev.role !== "system" && prev.role !== "developer") prev.role = "user";
    },
    synthesized: (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }),
    filler: () => ({ type: "message", role: "user", content: [{ type: "input_text", text: "[…]" }] }),
  });
  if (typeof (extra && extra.systemText) === "string" && extra.systemText !== "") {
    out.instructions = typeof out.instructions === "string" && out.instructions !== "" ? out.instructions + "\n\n" + extra.systemText : extra.systemText;
  }
  return out;
}

function sameWhole(it, item) {
  if (typeof it === "string") return it === item.text;
  return typeof it.content === "string" && it.content === item.text;
}

/** 整条目的文本换成新文本，其余字段不动 */
function wholeItem(it, text) {
  return typeof it === "string" ? text : Object.assign({}, it, { content: text });
}

/** Responses 的 usage：input_tokens 已含缓存命中 */
export function responsesUsage(resp) {
  const u = resp && resp.usage;
  if (!u || typeof u !== "object") return null;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const input = num(u.input_tokens) + num(u.prompt_tokens);
  const output = num(u.output_tokens) + num(u.completion_tokens);
  return input > 0 ? { input, output } : null;
}
