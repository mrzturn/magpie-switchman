// OpenAI Chat Completions 协议的摘要适配：请求体 ↔ 核心消息，以及把视图写回请求体。
//
// 映射：
//   messages[].content（字符串或内容零件数组）里的 text 零件  → 正文
//   role: "tool" 消息的文本                                      → 工具结果
//   messages[].tool_calls[k].function.arguments                  → 工具调用（参数解析成对象）
//   messages[].reasoning_content                                 → 推理，只计 token
//   image_url / input_audio / file 零件，system / developer 消息 → 不透明，从不折叠
//   旧式 functions 调用（function_call 字段、role: "function"）→ 不产生核心消息，写回时原样放行
// 槽位 { msg, part }：part ≥ 0 是 content 零件的下标；-1-k 是第 k 个工具调用；REASONING_PART 是推理字段。
// tool_calls 与 reasoning_content 不是可折叠的块：消息被盖住时整个不发送，留着时原样保留；
// 只有视图把它们单独摘掉时（已完成的 compress 轮）才从消息上去掉。
//
// 重建（同 bili 的 coreToOpenai）：role: "tool" 是独立的角色，每条工具结果各是一条消息，从不合并、
// 从不被并入别的内容；合成的摘要 / nudge 只并进相邻的普通 user 消息，前一条是 tool 时另起一条 user。

import { assemble, makeIdFactory, parseCallArgs, textOf } from "./switchman.acp.wire.js";

const PART_TYPES = new Set(["text", "image_url", "input_audio", "file", "refusal"]);
// 推理字段的槽位：单独取一个远离调用编号的值（以前记 -2，和第 2 个工具调用的槽位 -1-1 重合，写回时分不清谁是谁）
const REASONING_PART = -1e9;

/** content 统一成零件数组（字符串 → 一个 text 零件） */
function partsOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

export function chatToCore(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const id = makeIdFactory();
  const calls = new Map();
  for (const m of messages) {
    if (!m || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) if (tc && tc.function) calls.set(tc.id, typeof tc.function.name === "string" ? tc.function.name : "");
  }
  const cores = [];
  const slots = [];
  const add = (core, msg, part) => {
    cores.push(core);
    slots.push({ msg, part });
  };
  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    if (!m || typeof m !== "object") continue;
    // 旧式 functions 调用（function_call 字段、role: "function" 的结果）不产生核心消息，写回时原样放行：
    // 它没有 id 可配对，折掉半边会留下一个没有结果的调用
    if (m.role === "function" || (m.function_call !== undefined && !Array.isArray(m.tool_calls))) continue;
    const role = m.role === "assistant" ? "assistant" : m.role === "system" || m.role === "developer" ? "system" : "user";
    const isTool = m.role === "tool";
    const parts = partsOf(m.content);
    for (let pi = 0; pi < parts.length; pi++) {
      const b = parts[pi];
      if (!b || typeof b !== "object") continue;
      if (b.type === "text") {
        const text = typeof b.text === "string" ? b.text : "";
        if (isTool) {
          const callId = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
          const name = calls.get(callId) || "";
          add({ id: id("user|tool-result|" + callId + "|" + name + "|" + text), role: "user", contentType: "tool-result", toolCallId: callId, toolName: name, text }, mi, pi);
        } else if (role !== "system") {
          add({ id: id(role + "|text|" + text), role, contentType: "text", text }, mi, pi);
        } else {
          add({ id: id("system|text|" + text), role: "system", contentType: "text", text }, mi, pi);
        }
      } else if (PART_TYPES.has(b.type)) {
        add({ id: id(role + "|opaque|" + JSON.stringify(b)), role, contentType: "opaque", text: "", opaque: b.type }, mi, pi);
      }
    }
    if (typeof m.reasoning_content === "string" && m.reasoning_content !== "") {
      add({ id: id("assistant|reasoning|" + m.reasoning_content), role: "assistant", contentType: "reasoning", text: m.reasoning_content }, mi, REASONING_PART);
    }
    if (Array.isArray(m.tool_calls)) {
      for (let k = 0; k < m.tool_calls.length; k++) {
        const tc = m.tool_calls[k];
        if (!tc || typeof tc !== "object" || !tc.function) continue;
        const name = typeof tc.function.name === "string" ? tc.function.name : "";
        const callId = typeof tc.id === "string" ? tc.id : "";
        add(
          {
            id: id("assistant|tool-call|" + callId + "|" + name + "|" + tc.function.arguments),
            role: "assistant",
            contentType: "tool-call",
            toolName: name,
            toolCallId: callId,
            text: typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments),
            input: parseCallArgs(tc.function.arguments),
          },
          mi,
          -1 - k,
        );
      }
    }
  }
  return { cores, slots };
}

/** 归一化角色：工具结果（含旧式的 role: "function"）单独算一类，它绝不能成为合并的目标 */
function roleOf(m) {
  if (m.role === "assistant") return "assistant";
  if (m.role === "system" || m.role === "developer") return "system";
  if (m.role === "tool" || m.role === "function") return "tool";
  return "user";
}

/** 声明的工具名：OpenAI 写法 tools[].function.name，旧式 functions[].name，以及直接给 name 的简化写法 */
export function chatToolNames(body) {
  const names = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t && t.function && typeof t.function.name === "string") names.push(t.function.name);
    else if (t && typeof t.name === "string") names.push(t.name);
  }
  for (const f of Array.isArray(body.functions) ? body.functions : []) if (f && typeof f.name === "string") names.push(f.name);
  return names;
}

export function chatApplyView(body, cores, slots, view, extra) {
  const out = assemble(body, cores, slots, view, extra, {
    role: roleOf,
    strict: true, // 相邻的 user 并成一条、相邻的 assistant 隔开；tool 不参与合并
    cloneBody: (b) => structuredClone(b),
    messagesOf: (o) => o.messages,
    commit: (o, list) => {
      o.messages = list;
    },
    applyItem: (m, slot, item) => {
      if (slot.part === REASONING_PART) return; // 推理字段从不改写
      if (slot.part < 0) {
        const tc = m.tool_calls[-1 - slot.part];
        if (tc && tc.function && item.inputOverride) tc.function.arguments = JSON.stringify(item.inputOverride);
        return;
      }
      const b = partsOf(m.content)[slot.part];
      if (b && b.type === "text") b.text = textOf(item);
    },
    keepMessage: (m, keptList) => {
      // 视图里摘掉的调用 / 推理（已完成的 compress 轮，见 view.js 的 droppedCompressTurns）：消息因别的零件还要留着时，
      // 把它们从这条消息上摘掉，别发出没有结果的调用。调用与推理都还在视图里时一个字节不动（请求体逐字节稳定）
      const keepPart = new Set(keptList.map((k) => k.slot.part));
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter((tc, k) => keepPart.has(-1 - k)) : null;
      const dropReasoning = typeof m.reasoning_content === "string" && m.reasoning_content !== "" && !keepPart.has(REASONING_PART);
      const strip = (next) => {
        if (calls && calls.length !== m.tool_calls.length) {
          if (calls.length === 0) delete next.tool_calls;
          else next.tool_calls = calls;
        }
        if (dropReasoning) delete next.reasoning_content;
        return next;
      };
      // 字符串 content 只可能对应一个文本块：没被改写就原样返回（请求体逐字节稳定）
      if (typeof m.content === "string") {
        const it = keptList.find((k) => k.slot.part >= 0);
        // 文本被折掉、消息却还要留着（给 tool_calls 当外壳）：留一条空内容的消息
        if (!it) return strip(Object.assign({}, m, { content: "" }));
        return !it.item.tag && it.item.text === m.content ? strip(m) : strip(Object.assign({}, m, { content: textOf(it.item) }));
      }
      // 零件数组：留下视图里还在的零件；不是内容零件的条目原样保留
      if (Array.isArray(m.content)) {
        const keep = new Set(keptList.map((k) => k.slot.part));
        const content = m.content.filter((b, i) => keep.has(i) || !(b && typeof b === "object" && PART_TYPES.has(b.type)));
        // 可折叠的文本全被折掉、又没有别的零件：别发空数组（上游会拒）
        if (content.length === 0) return strip(Object.assign({}, m, { content: calls && calls.length > 0 ? null : "" }));
        return strip(Object.assign({}, m, { content }));
      }
      // 既不是字符串也不是数组（工具调用消息常见的 content: null）：没有可折叠的块，原样返回
      return strip(m);
    },
    mergeUser: (prev, msg) => {
      prev.content = partsOf(prev.content).concat(partsOf(msg.content));
    },
    synthesized: (text) => ({ role: "user", content: [{ type: "text", text }] }),
    filler: () => ({ role: "user", content: "[…]" }),
  });
  appendChatSystem(out, extra && extra.systemText);
  if (extra && typeof extra.forceToolName === "string" && extra.forceToolName !== "") {
    out.tool_choice = { type: "function", function: { name: extra.forceToolName } };
  }
  return out;
}

/** 静态说明追加到第一条 system / developer 消息末尾（同 bili 的 injectOpenaiSystem）；没有就在最前面新建一条 */
function appendChatSystem(out, text) {
  if (typeof text !== "string" || text === "") return;
  for (let i = 0; i < out.messages.length; i++) {
    const m = out.messages[i];
    if (!m || (m.role !== "system" && m.role !== "developer")) continue;
    const copy = Object.assign({}, m);
    if (typeof copy.content === "string") copy.content = copy.content + "\n\n" + text;
    else copy.content = partsOf(copy.content).concat([{ type: "text", text }]);
    out.messages[i] = copy;
    return;
  }
  out.messages.unshift({ role: "system", content: text });
}

/** Chat 的 usage：prompt_tokens 已含缓存命中；cached_tokens 是它的子集，不能再加 */
export function chatUsage(resp) {
  const u = resp && resp.usage;
  if (!u || typeof u !== "object") return null;
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : 0);
  const input = num(u.prompt_tokens) + num(u.input_tokens) + num(u.inputTokens);
  const output = num(u.completion_tokens) + num(u.output_tokens) + num(u.outputTokens);
  return input > 0 ? { input, output } : null;
}
