// OpenAI Responses 协议的摘要适配：请求体 ↔ 核心消息，以及把视图写回请求体。
//
// input[] 是条目列表，按「形状」识别（与占位符折叠的口径一致）：
//   type: "message"                    content 是字符串或零件数组（input_text / output_text 是正文）
//   带 call_id + arguments / input     工具调用
//   带 call_id + output                工具结果（字符串或零件数组）
//   其它（reasoning、服务端工具条目）  不透明，只计 token
// 槽位 { msg, part }：part ≥ 0 是 content / output 零件的下标；-1 是工具调用；-3 是整个条目的文本；-4 是不透明条目。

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

/** 条目的归一化角色（与 toCore 的分类一一对应）：工具调用、推理是 assistant 侧；工具结果自成一类，从不合并 */
function entryRole(it) {
  if (!it || typeof it !== "object") return "user"; // input 里直接放的一段文本
  if (it.type === "message") return itemRole(it);
  if (typeof it.call_id !== "string" || it.call_id === "") return "assistant"; // reasoning 等不透明条目
  return isCall(it) ? "assistant" : "tool";
}

/** 会成为正文 / 工具结果核心的零件（没留在视图里的这种零件就是被折掉的，要剔除）：
 *  带字符串 text 的对象，以及数组里直接放的字符串 */
const isTextPart = (b) => typeof b === "string" || (!!b && typeof b === "object" && typeof b.text === "string");

export function responsesApplyView(body, cores, slots, view, extra) {
  const out = assemble(body, cores, slots, view, extra, {
    role: entryRole,
    // input 是平坦条目列表，不要求角色交替（同 bili 的 coreToResponses）：function_call / function_call_output
    // 各是独立条目，可以连续；合成内容只在前面正好是 user message 时才并入，否则另起一条 message
    strict: false,
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.input,
    commit: (o, list) => {
      o.input = list;
    },
    applyItem: (it, slot, item) => {
      // 只有工具调用会在零件层面改写：参数换成指针，保持原来的参数写法。文本由 keepMessage 统一写回
      if (slot.part !== -1 || !item.inputOverride) return;
      if (typeof it.arguments === "string") it.arguments = JSON.stringify(item.inputOverride);
      else if (typeof it.input === "string") it.input = JSON.stringify(item.inputOverride);
      else it.arguments = item.inputOverride;
    },
    keepMessage: (it, keptList) => {
      // 整条目就是一段文本（字符串 content，或 input 里直接放的字符串）
      const whole = keptList.find((k) => k.slot.part === -3);
      if (whole) return whole.item.tag ? wholeItem(it, textOf(whole.item)) : it;
      // 工具调用、不透明条目（reasoning 等）：没有可改写的零件，原样返回
      if (keptList.every((k) => k.slot.part < 0)) return it;
      // 零件数组：视图里还在的零件带上标签；被折掉的文本零件剔除；其余不透明零件原样保留
      const isMessage = it.type === "message";
      const parts = isMessage ? (Array.isArray(it.content) ? it.content : []) : partsOf(it.output);
      const byPart = new Map(keptList.map((k) => [k.slot.part, k.item]));
      const content = [];
      for (let i = 0; i < parts.length; i++) {
        const b = parts[i];
        const item = byPart.get(i);
        if (!item) {
          if (!isTextPart(b)) content.push(b);
        } else if (item.contentType === "opaque") content.push(b);
        // 零件数组里直接放的字符串（输出数组的简写）：写成完整的文本零件
        else content.push(b ? Object.assign({}, b, { text: textOf(item) }) : { type: "output_text", text: textOf(item) });
      }
      return Object.assign({}, it, isMessage ? { content } : { output: typeof it.output === "string" ? content.map((b) => b.text).join("\n") : content });
    },
    mergeUser: (prev, msg) => {
      const a = typeof prev.content === "string" ? [{ type: "input_text", text: prev.content }] : Array.isArray(prev.content) ? prev.content : [];
      prev.content = a.concat(msg.content);
    },
    synthesized: (text) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] }),
  });
  if (typeof (extra && extra.systemText) === "string" && extra.systemText !== "") {
    out.instructions = typeof out.instructions === "string" && out.instructions !== "" ? out.instructions + "\n\n" + extra.systemText : extra.systemText;
  }
  if (extra && typeof extra.forceToolName === "string" && extra.forceToolName !== "") {
    out.tool_choice = { type: "function", name: extra.forceToolName };
  }
  return out;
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
