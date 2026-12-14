// 摘要压缩 × 四个协议（二）：折叠之后的结构合法性，以及摘要、<acp> 标签、系统说明、nudge 各自落在哪。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn, applyCompression, SUMMARY_HEADER } from "../switchman.acp.index.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { render, texts, toolText, PROTOCOLS } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const LIMIT = 500000;
const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
// 本文件专测折叠后的结构：关掉按步留尾（preserveRecentSteps: 0）以保持「前 10 轮满前沿压成 b1」的夹具；留尾行为见 acp.test.js / acp-preserve-steps.test.js
const CONFIG = resolveAcpConfig({ preserveRecentSteps: 0 });
const FOLDED_TURNS = 10; // 前 10 轮工具往返（20 条核心消息）在前沿处压成块 b1，随后再追加新对话
const TURNS = 12;
const script = [{ user: "first user task" }];
for (let i = 0; i < TURNS; i++) script.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(400, "t" + i) });
script.push({ user: "latest question" });
const SUMMARY = "S".repeat(300);
const lineOf = (i) => "t" + i + " 000001"; // 第 i 个工具结果的第一行开头
const TAG = '<acp tokens="';

/** 做一次真实的前沿追加折叠：前 FOLDED_TURNS 轮满前沿压成 b1，然后追加后续对话并写回请求体 */
function folded(protocol) {
  const prefixBody = render(script.slice(0, 1 + FOLDED_TURNS), protocol);
  const prefix = toCore(protocol, prefixBody);
  const turn = (cores, state) => processTurn({ messages: cores, state, config: CONFIG, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
  const state = initialAcpState(); // 先过一遍 processTurn 给消息分配 ref（就地改 state）
  turn(prefix.cores, state);
  const a = applyCompression({
    state,
    messages: prefix.cores,
    ranges: [{ startId: "m00001", endId: "m000" + FOLDED_TURNS * 2, topic: "调研", summary: SUMMARY }],
    config: CONFIG,
    metaToolNames: new Set([COMPRESS]),
    callKey: "c_test",
    now: 1,
  });
  assert.equal(a.outcome, "applied", protocol + ": " + a.result);
  // 压缩完成后继续追加 2 轮工具往返与最新提问
  const body = render(script, protocol);
  const before = JSON.stringify(body);
  const { cores, slots } = toCore(protocol, body);
  const out = applyViewOf(protocol, body, cores, slots, turn(cores, a.state).view, { systemText: "SYS_NOTE", nudgeText: "NUDGE_TEXT" });
  return { body, out, before };
}

/** 请求里每一段「带文字的叶子」：{ role, kind, text }，kind = text | tool-result | call | system */
function leavesOf(b, protocol) {
  const out = [];
  const push = (role, kind, text) => out.push({ role, kind, text });
  const joined = (parts) => (parts || []).map((x) => (typeof x === "string" ? x : x.text || "")).join("\n");
  if (protocol === "anthropic") {
    for (const s of b.system || []) push("system", "system", s.text);
    for (const m of b.messages) {
      if (typeof m.content === "string") push(m.role, "text", m.content);
      else {
        for (const c of m.content) {
          if (c.type === "text") push(m.role, "text", c.text);
          else if (c.type === "tool_use") push(m.role, "call", JSON.stringify(c.input));
          else if (c.type === "tool_result") push(m.role, "tool-result", typeof c.content === "string" ? c.content : joined(c.content));
        }
      }
    }
  } else if (protocol === "chat") {
    for (const m of b.messages) {
      const role = m.role === "tool" ? "tool" : m.role === "system" || m.role === "developer" ? "system" : m.role;
      if (typeof m.content === "string") push(role, "text", m.content);
      else for (const p of m.content || []) if (p.type === "text") push(role, "text", p.text);
      for (const tc of m.tool_calls || []) push("assistant", "call", tc.function.arguments);
    }
  } else if (protocol === "responses") {
    if (typeof b.instructions === "string") push("system", "system", b.instructions);
    for (const it of b.input) {
      if (typeof it === "string") push("user", "text", it);
      else if (it.type === "message") {
        if (typeof it.content === "string") push(it.role, "text", it.content);
        else for (const p of it.content || []) if (typeof p.text === "string") push(it.role, "text", p.text);
      } else if (it.type === "function_call") push("assistant", "call", it.arguments);
      else if (it.type === "function_call_output") push("tool", "tool-result", typeof it.output === "string" ? it.output : joined(it.output));
    }
  } else {
    for (const p of (b.systemInstruction || {}).parts || []) push("system", "system", p.text);
    for (const c of b.contents) {
      const role = c.role === "model" ? "assistant" : "user";
      for (const p of c.parts) {
        if (typeof p.text === "string") push(role, "text", p.text);
        else if (p.functionCall) push("assistant", "call", JSON.stringify(p.functionCall.args));
        else if (p.functionResponse) push("tool", "tool-result", String(p.functionResponse.response.output));
      }
    }
  }
  return out;
}

/** 系统提示里的各段文本 */
function systemParts(b, protocol) {
  if (protocol === "anthropic") return b.system.map((s) => s.text);
  if (protocol === "chat") return b.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => (typeof m.content === "string" ? m.content : m.content.at(-1).text));
  if (protocol === "responses") return [b.instructions];
  return (b.systemInstruction || {}).parts.map((p) => p.text);
}

for (const protocol of PROTOCOLS) {
  test(`${protocol}：折叠后结构合法，被盖住的消失、摘要原位出现、留下的结果带上标签`, () => {
    const { body, out, before } = folded(protocol);
    assert.equal(JSON.stringify(body), before, "不改动传入的请求体");
    assertStillValid(out, protocol, body);
    const all = texts(out, protocol);
    for (let i = 0; i < FOLDED_TURNS; i++) assert.equal(all.some((t) => t.includes(lineOf(i))), false, lineOf(i) + " 应当被摘要盖住");
    for (let i = FOLDED_TURNS; i < TURNS; i++) {
      const hits = all.filter((t) => t.includes(lineOf(i)));
      assert.equal(hits.length, 1, lineOf(i) + " 应当留着");
      assert.ok(hits[0].startsWith(TAG), lineOf(i) + " 的标签要加在结果文本的最前面");
    }
    // 摘要只出现一次，位置就是第一条被盖住的消息：首条用户消息之后、第一条还留着的消息之前
    const summaries = all.filter((t) => t.startsWith(SUMMARY_HEADER + " — 调研\n" + SUMMARY));
    assert.equal(summaries.length, 1, "摘要恰好一条");
    const at = all.indexOf(summaries[0]);
    assert.ok(at > all.findIndex((t) => t.startsWith("first user task")), "摘要排在首条用户消息之后");
    assert.ok(at < all.findIndex((t) => t.includes(lineOf(FOLDED_TURNS))), "摘要排在第一条没被盖住的消息之前");
    assert.ok(JSON.stringify(out).length < before.length, "请求体变小");
  });

  test(`${protocol}：标签只加在正文与工具结果上；摘要是 user 内容；系统说明追加在系统提示里；nudge 在最后`, () => {
    const { body, out } = folded(protocol);
    const leaves = leavesOf(out, protocol);
    assert.equal(leaves.find((l) => l.text.startsWith(SUMMARY_HEADER)).role, "user", "摘要是 user 一侧的内容");
    for (const l of leaves) {
      if (l.kind === "call" || l.kind === "system") assert.equal(l.text.includes("<acp "), false, l.kind + " 上不该出现标签");
      else if (l.text.includes("<acp ")) assert.ok(l.text.startsWith(TAG), "标签必须在最前面: " + l.text.slice(0, 40));
    }
    // 系统说明只追加、不改写原有的系统提示
    const sys = systemParts(out, protocol);
    assert.ok(sys.at(-1).endsWith("SYS_NOTE"), "说明在系统提示的末尾");
    assert.ok(sys[0].startsWith(systemParts(body, protocol)[0]), "原有系统提示原样保留");
    assert.equal(sys.length, systemParts(body, protocol).length + (protocol === "anthropic" || protocol === "gemini" ? 1 : 0));
    const last = leaves.at(-1);
    assert.deepEqual([last.role, last.text], ["user", "NUDGE_TEXT"], "nudge 是最后一段 user 内容");
  });
}
