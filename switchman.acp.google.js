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
//
// 重建（同 bili 的 coreToGoogle）：Gemini 拒绝不交替的角色，所以同侧的 content 并成一条。
// user 侧并进来的纯文本（摘要 / nudge）排在 functionResponse 之前（bili #3159：Vertex 拒绝
// 「纯文本排在 functionResponse 之后」）；目标是 Claude 家族模型时不重排（bili #5390：
// Anthropic-behind-Google 的后端反过来要求工具结果在前）。

import { assemble, makeIdFactory, textOf } from "./switchman.acp.wire.js";

const isThought = (part) => part.thought === true || part.thought === "true";
const callOf = (part) => (part.functionCall !== undefined ? part.functionCall : part.function_call);
const responseOf = (part) => (part.functionResponse !== undefined ? part.functionResponse : part.function_response);
/** 目标模型是不是 Claude 家族（名字里带 claude） */
const isClaudeTarget = (body) => typeof body.model === "string" && /claude/i.test(body.model);

/** functionResponse.response 里的文本：有字符串字段就按字段顺序拼起来，纯结构化结果整体序列化 */
function responseText(resp) {
  if (typeof resp === "string") return resp;
  if (!resp || typeof resp !== "object") return resp === undefined || resp === null ? "" : String(resp);
  if (Array.isArray(resp)) return JSON.stringify(resp);
  const keys = Object.keys(resp).filter((k) => typeof resp[k] === "string");
  if (keys.length === 0) return JSON.stringify(resp);
  return keys.map((k) => resp[k]).join("\n\n");
}

/** 给工具结果加上标签：只改第一个文本字段（标签写在该字段原文的前面），其余字段（error 等）原样保留 */
function tagResponse(resp, tag) {
  if (tag === "") return resp; // 没加标签：一个字节都不动
  if (typeof resp === "string") return tag + resp;
  if (!resp || typeof resp !== "object" || Array.isArray(resp)) return { output: tag + responseText(resp) };
  const keys = Object.keys(resp).filter((k) => typeof resp[k] === "string");
  if (keys.length === 0) return { output: tag + responseText(resp) };
  return Object.assign({}, resp, { [keys[0]]: tag + resp[keys[0]] });
}

export function googleToCore(body) {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const id = makeIdFactory();
  const byId = new Map();
  const byName = new Map();
  for (const c of contents) {
    for (const part of Array.isArray(c && c.parts) ? c.parts : []) {
      const fc = part && callOf(part);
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
      // 带签名的 part 一律不透明。签名也可能落在 functionCall 上：记下它的 id 与名字，
      // 原子才能把它和 functionResponse 绑在一起（配对规则见 switchman.acp.atoms.js）
      const signed = part.thoughtSignature !== undefined || part.thought_signature !== undefined;
      const fc0 = signed ? callOf(part) : undefined;
      if (signed) {
        const call = fc0 && typeof fc0 === "object" ? { toolCallId: typeof fc0.id === "string" ? fc0.id : "name:" + (typeof fc0.name === "string" ? fc0.name : ""), toolName: typeof fc0.name === "string" ? fc0.name : "" } : {};
        add({ id: id("signed|" + JSON.stringify(part)), role, contentType: "opaque", text: "", opaque: "thoughtSignature", ...call }, mi, pi);
        continue;
      }
      if (typeof part.text === "string") {
        if (isThought(part)) {
          add({ id: id("assistant|reasoning|" + part.text), role: "assistant", contentType: "reasoning", text: part.text }, mi, pi);
        } else {
          add({ id: id(role + "|text|" + part.text), role, contentType: "text", text: part.text }, mi, pi);
        }
        continue;
      }
      const fc = callOf(part);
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
      const fr = responseOf(part);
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
  const keepOrder = isClaudeTarget(body);
  const out = assemble(body, cores, slots, view, extra, {
    role: (c) => (c.role === "model" ? "assistant" : "user"),
    strict: true, // Gemini 拒绝不交替的角色
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.contents,
    commit: (o, list) => {
      o.contents = list;
    },
    applyItem: (c, slot, item) => {
      const part = Array.isArray(c.parts) ? c.parts[slot.part] : undefined;
      if (!part || typeof part !== "object") return;
      if (item.inputOverride) {
        const fc = callOf(part);
        if (fc && typeof fc === "object") fc.args = item.inputOverride;
        return;
      }
      if (typeof part.text === "string") part.text = textOf(item);
      else {
        const fr = responseOf(part);
        if (fr && typeof fr === "object") fr.response = tagResponse(fr.response, item.tag || "");
      }
    },
    keepMessage: (c, keptList) => {
      // 每个 part 都对应一条核心消息：留下视图里还在的 part。
      // 被折掉的 functionCall 不能留——它的 functionResponse 也一起折了，留下就是一个没有结果的调用（上游会拒）
      const parts = Array.isArray(c.parts) ? c.parts : [];
      const keep = new Set(keptList.map((k) => k.slot.part));
      return Object.assign({}, c, { parts: parts.filter((p, i) => keep.has(i)) });
    },
    mergeUser: (prev, msg) => {
      const parts = (Array.isArray(prev.parts) ? prev.parts : []).concat(msg.parts);
      prev.parts = keepOrder ? parts : textFirst(parts);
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
  if (extra && typeof extra.forceToolName === "string" && extra.forceToolName !== "") {
    out.toolConfig = Object.assign({}, out.toolConfig, {
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: [extra.forceToolName] },
    });
  }
  return out;
}

/**
 * bili #3159：user content 里若有纯文本排在 functionResponse 之后，把「可移动的纯文本」稳定地
 * 提到所有非文本 part 之前；已经是安全的形状就原样返回（保持逐字节稳定）。
 * 带签名的文本、thought、媒体、函数调用与响应之间的相对顺序不变——不丢、不改名、不改写。
 */
function textFirst(parts) {
  const first = parts.findIndex((p) => p && responseOf(p) !== undefined);
  if (first < 0) return parts;
  const movable = (p) => !!p && typeof p.text === "string" && !isThought(p) && p.thoughtSignature === undefined && p.thought_signature === undefined;
  for (let i = first; i < parts.length; i++) {
    if (movable(parts[i])) return parts.filter(movable).concat(parts.filter((p) => !movable(p)));
  }
  return parts;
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
