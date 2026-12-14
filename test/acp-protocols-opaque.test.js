// 摘要压缩 × 四个协议（四）：不透明内容——图片、文档、签名、推理——从不改写，
// 而且折叠从不把调用和它的结果拆开（结果里带图也一样）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn, applyCompression } from "../switchman.acp.index.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { render, texts, toolText } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const LIMIT = 500000;
const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
// 两套配置都关掉按步留尾（preserveRecentSteps: 0）：本文件的小夹具专测不透明原子，留尾行为见 acp-preserve-steps.test.js
const CONFIG = resolveAcpConfig({ preserveRecentMessages: 1, preserveRecentTokens: 0, preserveRecentSteps: 0, appendOnly: false });
const APPEND_CONFIG = resolveAcpConfig({ preserveRecentSteps: 0 });
const TURNS = 12;
const script = [{ user: "q" }];
for (let i = 0; i < TURNS; i++) script.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(400, "t" + i) });
script.push({ user: "after" });
const callId = (protocol, turn) => (protocol === "anthropic" ? "toolu_" : "call_") + String(turn + 1).padStart(3, "0");
const IMG = "data:image/png;base64,AAAA";

/** 各协议里往对话中放进不透明内容；collect 把它们原样取出来（写回前后必须逐项相同） */
const OPAQUE = {
  anthropic: {
    // 用户消息里的图片与文档、assistant 的 thinking 块、带图片的工具结果
    decorate(b) {
      const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
      const doc = { type: "document", source: { type: "text", media_type: "text/plain", data: "spec" }, title: "spec" };
      b.messages.splice(1, 0, { role: "user", content: [image, doc, { type: "text", text: "see attached" }] });
      b.messages[2].content.unshift({ type: "thinking", thinking: "let me run it", signature: "SIG" });
      b.messages[3].content = [{ type: "tool_result", tool_use_id: "toolu_001", content: [{ type: "text", text: "screenshot captured" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "BBBB" } }] }];
    },
    collect: (b) => b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "image" || c.type === "document" || c.type === "thinking" || (c.type === "tool_result" && Array.isArray(c.content))),
  },
  chat: {
    decorate(b) {
      b.messages.splice(2, 0, { role: "user", content: [{ type: "image_url", image_url: { url: IMG } }, { type: "text", text: "see attached" }] });
      b.messages[3].reasoning_content = "thinking about the command";
    },
    collect: (b) =>
      b.messages.flatMap((m) => [
        ...(Array.isArray(m.content) ? m.content.filter((p) => p.type !== "text") : []),
        ...(m.reasoning_content !== undefined ? [{ reasoning_content: m.reasoning_content }] : []),
      ]),
  },
  responses: {
    decorate(b) {
      const reasoning = { type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "ENC" };
      b.input.splice(1, 0, { type: "message", role: "user", content: [{ type: "input_image", image_url: IMG }, { type: "input_text", text: "see attached" }] }, reasoning);
      b.input[4].output = [{ type: "input_text", text: "screenshot captured" }, { type: "input_image", image_url: "data:image/png;base64,BBBB" }];
    },
    collect: (b) =>
      b.input
        .filter((it) => it && typeof it === "object")
        .flatMap((it) => (it.type === "reasoning" ? [it] : [...(Array.isArray(it.content) ? it.content : []), ...(Array.isArray(it.output) ? it.output : [])].filter((p) => p.type === "input_image"))),
  },
  gemini: {
    decorate(b) {
      const inline = { inlineData: { mimeType: "image/png", data: "AAAA" } };
      b.contents.splice(1, 0, { role: "user", parts: [inline, { text: "see attached" }] });
      // 第 0 轮的 model content：带签名的 thought，以及带签名的 functionCall
      const model = b.contents[2];
      model.parts.unshift({ text: "plan", thought: true, thoughtSignature: "SIG1" });
      model.parts[1].thoughtSignature = "SIG2";
    },
    collect: (b) => b.contents.flatMap((c) => c.parts).filter((p) => p.inlineData !== undefined || p.thoughtSignature !== undefined || p.thought === true),
  },
};

/** 把第 first…last 轮（从 0 数）工具往返压成块，再带着 nudge 写回 */
function fold(protocol, body, first, last, cfg = CONFIG) {
  const { cores, slots } = toCore(protocol, body);
  const state = initialAcpState(); // 先过一遍 processTurn 给消息分配 ref（就地改 state）
  const turn = (st) => processTurn({ messages: cores, state: st, config: cfg, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
  turn(state);
  const byRaw = state.messageRefs.byRaw;
  // 范围的起点落在第 first 轮的调用上（不透明的调用没有数字 ref，就退到它的结果上），终点落在第 last 轮的结果上
  const refsOf = (i) => ({
    call: byRaw[cores.find((c) => c.toolCallId === callId(protocol, i) && c.role === "assistant").id],
    result: byRaw[cores.find((c) => c.toolCallId === callId(protocol, i) && c.role !== "assistant").id],
  });
  const a0 = refsOf(first);
  const a = applyCompression({ state, messages: cores, ranges: [{ startId: a0.call !== "BLOCKED" ? a0.call : a0.result, endId: refsOf(last).result, summary: "S".repeat(300) }], config: cfg, metaToolNames: new Set([COMPRESS]), callKey: "c_test", now: 1 });
  if (a.outcome !== "applied") return { out: null, applied: a.outcome, result: a.result };
  const out = applyViewOf(protocol, body, cores, slots, turn(a.state).view, { nudgeText: "NUDGE" });
  return { out, applied: a.outcome, result: a.result };
}

/** 第 turn 轮的调用与结果是否都还在请求里 */
function hasPair(b, protocol, turn) {
  const id = callId(protocol, turn);
  if (protocol === "anthropic") {
    const blocks = b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    return blocks.some((c) => c.type === "tool_use" && c.id === id) && blocks.some((c) => c.type === "tool_result" && c.tool_use_id === id);
  }
  if (protocol === "chat") return b.messages.some((m) => (m.tool_calls || []).some((tc) => tc.id === id)) && b.messages.some((m) => m.role === "tool" && m.tool_call_id === id);
  if (protocol === "responses") return b.input.some((it) => it.type === "function_call" && it.call_id === id) && b.input.some((it) => it.type === "function_call_output" && it.call_id === id);
  const parts = b.contents.flatMap((c) => c.parts);
  return parts.some((p) => p.functionCall && p.functionCall.id === id) && parts.some((p) => p.functionResponse && p.functionResponse.id === id);
}

for (const protocol of Object.keys(OPAQUE)) {
  const decorated = () => {
    const body = render(script, protocol);
    OPAQUE[protocol].decorate(body);
    return body;
  };

  test(`${protocol}：图片、文档、签名、推理从不改写；折叠别处之后它们逐项原样还在`, () => {
    const body = decorated();
    const before = JSON.stringify(body);
    const { out, applied, result } = fold(protocol, body, 1, 8);
    assert.equal(applied, "applied", result);
    assert.equal(JSON.stringify(body), before, "不改动传入的请求体");
    assert.deepEqual(OPAQUE[protocol].collect(out), OPAQUE[protocol].collect(body));
    assertStillValid(out, protocol, body);
    const all = texts(out, protocol);
    for (let i = 1; i <= 8; i++) assert.equal(all.some((t) => t.includes("t" + i + " 000001")), false, "t" + i + " 应当被折掉");
    assert.ok(all.some((t) => t.includes("t9 000001")), "没被折掉的留着");
    assert.ok(all.includes("NUDGE"), "nudge 在");
  });

  if (protocol !== "chat") {
    test(`${protocol}：折叠范围从带不透明结果的那一轮开始——范围让开它，调用与结果成对保留`, () => {
      const body = decorated();
      const { out, applied, result } = fold(protocol, body, 0, 8);
      assert.equal(applied, "applied", result);
      assert.equal(hasPair(out, protocol, 0), true, "第 0 轮的调用与结果都还在");
      assert.deepEqual(OPAQUE[protocol].collect(out), OPAQUE[protocol].collect(body));
      assertStillValid(out, protocol, body);
      const all = texts(out, protocol);
      for (let i = 1; i <= 8; i++) assert.equal(all.some((t) => t.includes("t" + i + " 000001")), false, "t" + i + " 应当被折掉");
    });
  }

  test(`${protocol}：appendOnly 全前沿折叠跳过不透明原子并覆盖到尾端（不留尾时）`, () => {
    const body = decorated();
    // chat 的不透明内容在用户图片消息上，第 0 轮工具往返及其 reasoning_content 本身可折；
    // 其余三协议第 0 轮工具往返带不透明载荷（图片/签名），被原位保留，前沿从第 1 轮开始。
    const startTurn = protocol === "chat" ? 0 : 1;
    const { out, applied, result } = fold(protocol, body, startTurn, 11, APPEND_CONFIG);
    assert.equal(applied, "applied", result);
    if (protocol === "chat") {
      const images = (b) => OPAQUE.chat.collect(b).filter((x) => x.type === "image_url");
      assert.deepEqual(images(out), images(body), "不透明图片消息原样保留");
      assert.equal(hasPair(out, protocol, 0), false, "可折的第 0 轮已被前沿折掉");
    } else {
      assert.equal(hasPair(out, protocol, 0), true, "带不透明载荷的第 0 轮调用与结果成对保留");
      assert.deepEqual(OPAQUE[protocol].collect(out), OPAQUE[protocol].collect(body));
    }
    assertStillValid(out, protocol, body);
    const all = texts(out, protocol);
    for (let i = startTurn; i <= 11; i++) assert.equal(all.some((t) => t.includes("t" + i + " 000001")), false, "t" + i + " 应当被折掉");
  });
}
