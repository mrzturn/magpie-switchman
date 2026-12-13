// Google Gemini 协议的摘要适配：请求体 ↔ 核心消息，以及把视图写回请求体。
//
// contents[].parts[] 里一个 part 就是一条核心消息：
//   text（且不是 thought）            → 正文；角色 model 归一为 assistant
//   functionCall                     → 工具调用（args 是对象）
//   functionResponse.response        → 工具结果里的文本
//   thought 文本 / 带 thoughtSignature 的 part / inlineData / fileData → 不透明，从不改写
// Gemini 3 会校验它发出的 thoughtSignature：带签名的 part 改动一个字节都会被拒，所以一律当作不可折。
// 兼容 camelCase（functionCall）与 snake_case（function_call）两种字段写法。
// 槽位 { msg, part }：part 是 parts 的下标。

import { assemble, makeIdFactory, textOf } from "./switchman.acp.wire.js";

/** functionResponse.response 里的文本：有字符串字段就按字段顺序拼起来，纯结构化结果整体序列化 */
function responseText(resp) {
  if (typeof resp === "string") return resp;
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return "";
  const keys = Object.keys(resp).filter((k) => typeof resp[k] === "string");
  if (keys.length === 0) return JSON.stringify(resp);
  return keys.map((k) => resp[k]).join("\n\n");
}

export function googleToCore(body) {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const id = makeIdFactory();
  const byId = new Map();
  const byName = new Map();
  for (const c of contents) {
    for (const part of Array.isArray(c && c.parts) ? c.parts : []) {
      const fc = part && (part.functionCall !== undefined ? part.functionCall : part.function_call);
      if (!fc || typeof fc !== "object") continue;
      const call = { name: typeof fc.name === "string" ? fc.name : "", args: fc.args };
      if (typeof fc.id === "string") byId.set(fc.id, call);
      if (call.name !== "") byName.set(call.name, call);
    }
  }
  const cores = [];
  const slots = [];
  const add = (core, msg, part) => {
    cores.push(core);
    slots.push({ msg, part });
  };
  for (let mi = 0; mi < contents.length; mi++) {
    const c = contents[mi];
    if (!c || typeof c !== "object") continue;
    const role = c.role === "model" ? "assistant" : "user";
    const parts = Array.isArray(c.parts) ? c.parts : [];
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi];
      if (!part || typeof part !== "object") {
        continue;
      }
      const signed = part.thoughtSignature !== undefined || part.thought_signature !== undefined;
      if (signed) {
        add({ id: id("signed|" + JSON.stringify(part)), role, contentType: "opaque", text: "", opaque: "thoughtSignature" }, mi, pi);
        continue;
      }
      if (typeof part.text === "string") {
        if (part.thought === true || part.thought === "true") {
          add({ id: id("assistant|reasoning|" + part.text), role: "assistant", contentType: "reasoning", text: part.text }, mi, pi);
        } else {
          add({ id: id(role + "|text|" + part.text), role, contentType: "text", text: part.text }, mi, pi);
        }
        continue;
      }
      const fc = part.functionCall !== undefined ? part.functionCall : part.function_call;
      if (fc && typeof fc === "object") {
        const name = typeof fc.name === "string" ? fc.name : "";
        add(
          {
            id: id("assistant|tool-call|" + (typeof fc.id === "string" ? fc.id : "") + "|" + name + "|" + JSON.stringify(fc.args)),
            role: "assistant",
            contentType: "tool-call",
            toolName: name,
            toolCallId: typeof fc.id === "string" ? fc.id : "name:" + name,
            text: JSON.stringify(fc.args === undefined ? {} : fc.args),
            input: fc.args && typeof fc.args === "object" ? fc.args : {},
          },
          mi,
          pi,
        );
        continue;
      }
      const fr = part.functionResponse !== undefined ? part.functionResponse : part.function_response;
      if (fr && typeof fr === "object") {
        const name = typeof fr.name === "string" ? fr.name : "";
        const call = (typeof fr.id === "string" ? byId.get(fr.id) : undefined) || byName.get(name);
        const text = responseText(fr.response);
        add({ id: id("user|tool-result|" + name + "|" + text), role: "user", contentType: "tool-result", toolCallId: call ? (typeof fr.id === "string" ? fr.id : "name:" + name) : "", toolName: name, text }, mi, pi);
      } else {
        add({ id: id(role + "|opaque|" + JSON.stringify(part)), role, contentType: "opaque", text: "", opaque: Object.keys(part)[0] }, mi, pi);
      }
    }
  }
  return { cores, slots };
}

/** 声明的工具名：tools[].functionDeclarations[].name（也认 function_declarations） */
export function googleToolNames(body) {
  const names = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    const decls = t && (t.functionDeclarations !== undefined ? t.functionDeclarations : t.function_declarations);
    for (const d of Array.isArray(decls) ? decls : []) if (d && typeof d.name === "string") names.push(d.name);
  }
  return names;
}

export function googleApplyView(body, cores, slots, view, extra) {
  const out = assemble(body, cores, slots, view, extra, {
    role: (c) => (c.role === "model" ? "assistant" : "user"),
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.contents,
    commit: (o, list) => {
      o.contents = list;
    },
    applyItem: (c, slot, item) => {
      const part = Array.isArray(c.parts) ? c.parts[slot.part] : undefined;
      if (!part || typeof part !== "object") return;
      if (item.inputOverride) {
        const fc = part.functionCall !== undefined ? part.functionCall : part.function_call;
        if (fc && typeof fc === "object") fc.args = item.inputOverride;
        return;
      }
      if (typeof part.text === "string") part.text = textOf(item);
      else {
        const fr = part.functionResponse !== undefined ? part.functionResponse : part.function_response;
        if (fr && typeof fr === "object") fr.response = replaceResponse(fr.response, textOf(item));
      }
    },
    keepMessage: (c, keptList) => {
      // 留下视图里还在的 part；不透明 part（签名、thought、媒体）原样保留
      const parts = Array.isArray(c.parts) ? c.parts : [];
      const keep = new Set(keptList.map((k) => k.slot.part));
      return Object.assign({}, c, { parts: parts.filter((p, i) => keep.has(i) || isOpaquePart(p)) });
    },
    mergeUser: (prev, msg) => {
      prev.parts = (Array.isArray(prev.parts) ? prev.parts : []).concat(msg.parts);
    },
    synthesized: (text) => ({ role: "user", parts: [{ text }] }),
    filler: () => ({ role: "user", parts: [{ text: "[…]" }] }),
  });
  const text = extra && extra.systemText;
  if (typeof text === "string" && text !== "") {
    const key = out.systemInstruction !== undefined ? "systemInstruction" : out.system_instruction !== undefined ? "system_instruction" : null;
    if (key === null) out.systemInstruction = { parts: [{ text }] };
    else {
      const sys = Object.assign({}, out[key]);
      sys.parts = (Array.isArray(sys.parts) ? sys.parts : []).concat([{ text }]);
      out[key] = sys;
    }
  }
  return out;
}

/** 不透明 part：带签名、thought、媒体，或既不是文本也不是函数调用/响应 */
function isOpaquePart(p) {
  if (!p || typeof p !== "object") return false;
  if (p.thoughtSignature !== undefined || p.thought_signature !== undefined || p.thought === true) return true;
  if (typeof p.text === "string") return false;
  if (p.functionCall !== undefined || p.function_call !== undefined) return true; // 调用本身不折叠，原样保留
  if (p.functionResponse !== undefined || p.function_response !== undefined) return false;
  return true;
}

/** 把 functionResponse.response 换成带标签的新文本，尽量保留原有的字段名 */
function replaceResponse(resp, text) {
  if (typeof resp === "string") return text;
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return { output: text };
  const keys = Object.keys(resp).filter((k) => typeof resp[k] === "string");
  if (keys.length === 0) return { output: text };
  const out = Object.assign({}, resp);
  out[keys[0]] = text;
  for (let i = 1; i < keys.length; i++) out[keys[i]] = "";
  return out;
}

/** Gemini 的 usage：promptTokenCount 已含缓存命中；candidatesTokenCount 是输出 */
export function googleUsage(resp) {
  const u = resp && resp.usageMetadata;
  if (!u || typeof u !== "object") return null;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const input = num(u.promptTokenCount) + num(u.prompt_token_count);
  const output = num(u.candidatesTokenCount) + num(u.candidates_token_count);
  return input > 0 ? { input, output } : null;
}
