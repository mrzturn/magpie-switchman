// 摘要压缩 × 四个协议（五）：并行工具调用（一次 assistant 发起多个调用、多个结果）的折叠与原子完整性，
// 以及旧的 compress 调用在四个协议里都换成短指针、最新一次成功的原样保留。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn, applyCompression, callKeyOfContent } from "../switchman.acp.index.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { render, texts, toolText, PROTOCOLS } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const LIMIT = 500000;
const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
// 小夹具专测并行调用与 compress 轮：关掉按步留尾（preserveRecentSteps: 0），留尾行为见 acp-preserve-steps.test.js
const CONFIG = resolveAcpConfig({ minCompressRange: 0, preserveRecentMessages: 1, preserveRecentTokens: 0, preserveRecentSteps: 0, appendOnly: false });
const RETIRED = "[switchman: retired compress call]";

/** 从四个协议的请求体里找出所有 compress 工具调用的 content 参数 */
function compressArgsOf(b, protocol) {
  if (protocol === "anthropic") {
    return b.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_use" && c.name === COMPRESS).map((c) => c.input.content);
  }
  if (protocol === "chat") {
    return b.messages.flatMap((m) => m.tool_calls || []).filter((tc) => tc.function && tc.function.name === COMPRESS).map((tc) => JSON.parse(tc.function.arguments).content);
  }
  if (protocol === "responses") {
    return b.input.filter((it) => it && it.type === "function_call" && it.name === COMPRESS).map((it) => JSON.parse(it.arguments).content);
  }
  return b.contents.flatMap((c) => c.parts).filter((p) => p.functionCall && p.functionCall.name === COMPRESS).map((p) => p.functionCall.args.content);
}

/** 一次并行调用（三个调用一起发），前后各接若干普通工具往返 */
const PARALLEL_SCRIPT = [
  { user: "first task" },
  {
    calls: [
      { tool: "Read", input: { file_path: "a.js" }, result: toolText(300, "pA") },
      { tool: "Read", input: { file_path: "b.js" }, result: toolText(300, "pB") },
      { tool: "Read", input: { file_path: "c.js" }, result: toolText(300, "pC") },
    ],
  },
  { tool: "Bash", input: { command: "test" }, result: toolText(300, "after1") },
  {
    calls: [
      { tool: "Read", input: { file_path: "d.js" }, result: toolText(300, "pD") },
      { tool: "Read", input: { file_path: "e.js" }, result: toolText(300, "pE") },
    ],
  },
  { user: "latest" },
];

for (const protocol of PROTOCOLS) {
  test(`${protocol}：并行工具调用是同一个原子——折其中半个会自动整批一起折，第二批并行调用原样保留`, () => {
    const body = render(PARALLEL_SCRIPT, protocol);
    const { cores, slots } = toCore(protocol, body);
    const state = initialAcpState();
    const turn = (st) => processTurn({ messages: cores, state: st, config: CONFIG, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
    turn(state);
    const byRaw = state.messageRefs.byRaw;
    const refOf = (tag) => byRaw[cores.find((c) => c.text.includes(tag + " 000001")).id];
    // 范围只指第一批里的第二个结果 pB（它和 pA / pC 同属一个原子）
    const a = applyCompression({ state, messages: cores, ranges: [{ startId: refOf("pB"), endId: refOf("pB"), summary: "S".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: "c_p", now: 1 });
    assert.equal(a.outcome, "applied", a.result);
    const out = applyViewOf(protocol, body, cores, slots, turn(a.state).view, { nudgeText: "NUDGE" });
    assertStillValid(out, protocol, body, protocol);
    const all = texts(out, protocol);
    // 第一批并行调用（pA / pB / pC）全部被一起折掉；after1 与第二批（pD / pE）全部完好
    for (const gone of ["pA", "pB", "pC"]) assert.equal(all.some((t) => t.includes(gone + " 000001")), false, gone + " 应随同一原子一起折掉");
    for (const kept of ["after1", "pD", "pE"]) assert.equal(all.some((t) => t.includes(kept + " 000001")), true, kept + " 应当留着");
  });

  test(`${protocol}：只折并行调用之前的普通往返，保留整批并行调用不破坏配对`, () => {
    const body = render([{ user: "q" }, { tool: "Bash", input: { command: "prep" }, result: toolText(300, "prep") }, PARALLEL_SCRIPT[1], { user: "latest" }], protocol);
    const { cores, slots } = toCore(protocol, body);
    const state = initialAcpState();
    const turn = (st) => processTurn({ messages: cores, state: st, config: CONFIG, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
    turn(state);
    const refPrep = state.messageRefs.byRaw[cores.find((c) => c.text.includes("prep 000001")).id];
    const a = applyCompression({ state, messages: cores, ranges: [{ startId: refPrep, endId: refPrep, summary: "S".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: "c_prep", now: 1 });
    assert.equal(a.outcome, "applied", a.result);
    const out = applyViewOf(protocol, body, cores, slots, turn(a.state).view, {});
    assertStillValid(out, protocol, body, protocol);
    const all = texts(out, protocol);
    assert.equal(all.some((t) => t.includes("prep 000001")), false);
    for (const kept of ["pA", "pB", "pC"]) assert.equal(all.some((t) => t.includes(kept + " 000001")), true, kept + " 应当留着");
  });

  test(`${protocol}：成功的 compress 调用都换成 retired 短指针（摘要由块渲染，不重复占上下文）`, () => {
    const content1 = "m00001–m00002\n" + "A".repeat(200);
    const content2 = "m00003–m00004\n" + "B".repeat(200);
    const script = [
      { user: "q" },
      { tool: "Bash", input: { command: "s1" }, result: toolText(300, "s1") },
      { tool: "Bash", input: { command: "s2" }, result: toolText(300, "s2") },
      { tool: COMPRESS, input: { content: content1 }, result: "[Compressed m00001–m00002 → 1 block(s), ~100 tokens saved.]" },
      { assistant: "ok1" },
      { tool: COMPRESS, input: { content: content2 }, result: "[Compressed m00003–m00004 → 1 block(s), ~100 tokens saved.]" },
      { assistant: "ok2" },
    ];
    const body = render(script, protocol);
    const { cores, slots } = toCore(protocol, body);
    const state = initialAcpState();
    const turn = (st) => processTurn({ messages: cores, state: st, config: CONFIG, limit: LIMIT, tokenCount: 10000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
    turn(state);
    const refOf = (tag) => state.messageRefs.byRaw[cores.find((c) => c.text.includes(tag + " 000001")).id];
    const a1 = applyCompression({ state, messages: cores, ranges: [{ startId: refOf("s1"), endId: refOf("s1"), summary: "A".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: callKeyOfContent({ content: content1 }), now: 1 });
    assert.equal(a1.outcome, "applied", a1.result);
    const a2 = applyCompression({ state: a1.state, messages: cores, ranges: [{ startId: refOf("s2"), endId: refOf("s2"), summary: "B".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: callKeyOfContent({ content: content2 }), now: 2 });
    assert.equal(a2.outcome, "applied", a2.result);
    const out = applyViewOf(protocol, body, cores, slots, turn(a2.state).view, {});
    assertStillValid(out, protocol, body, protocol);
    const args = compressArgsOf(out, protocol);
    assert.equal(args.length, 2);
    // 旧调用换成「范围头 + 短指针」：头留在首行示范格式，所以这里断言包含而不是开头
    assert.ok(args[0].includes(RETIRED) && args[0].includes("block b1"), protocol + ": 旧调用换成短指针: " + args[0]);
    assert.ok(args[1].includes(RETIRED) && args[1].includes("block b2"), protocol + ": 最新一次成功的调用也换成短指针: " + args[1]);
    // 摘要本身仍在视图里（由块渲染），只是不再在调用参数里重复
    const all = texts(out, protocol);
    assert.equal(all.some((t) => t.includes("B".repeat(200))), true, protocol + ": b2 的摘要应在视图里");
  });

  test(`${protocol}：被盖住的消息排在多块消息后面时，摘要落在原位、原文不再发送`, () => {
    // 一条消息里有多个块时，核心消息数会超过线协议消息数。摘要的 at 是核心下标，
    // 直接当消息下标用会走到不存在的消息上（anthropic 抛错 → 钩子 fail-open → 摘要整体失效）
    const script = [
      { user: "first task" },
      { calls: [1, 2, 3, 4].map((i) => ({ tool: "Read", input: { file_path: "p" + i + ".js" }, result: toolText(300, "p" + i) })) },
      { tool: "Bash", input: { command: "test" }, result: toolText(300, "after1") },
      { tool: "Bash", input: { command: "test2" }, result: toolText(300, "after2") },
      { tool: "Bash", input: { command: "test3" }, result: toolText(300, "after3") },
      { user: "latest" },
    ];
    const body = render(script, protocol);
    const { cores, slots } = toCore(protocol, body);
    const state = initialAcpState();
    const turn = (st) => processTurn({ messages: cores, state: st, config: CONFIG, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
    turn(state);
    const refOf = (tag) => state.messageRefs.byRaw[cores.find((c) => c.text.includes(tag + " 000001")).id];
    const a = applyCompression({ state, messages: cores, ranges: [{ startId: refOf("after2"), endId: refOf("after2"), summary: "S".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: "c_late", now: 1 });
    assert.equal(a.outcome, "applied", a.result);
    const out = applyViewOf(protocol, body, cores, slots, turn(a.state).view, { nudgeText: "NUDGE" });
    assertStillValid(out, protocol, body, protocol);
    const all = texts(out, protocol);
    assert.equal(all.some((t) => t.includes("after2 000001")), false, protocol + ": 被块盖住的原文不再发送");
    // 摘要落在它盖住的位置附近：第一批结果之后、after3 之前
    //（gemini 把合成的 user 内容并进前一条 user 消息时按它的惯例把文本排在最前）
    const at = all.findIndex((t) => t.includes("S".repeat(200)));
    assert.ok(at > all.findIndex((t) => t.includes("p4 000001")) && at < all.findIndex((t) => t.includes("after3 000001")), protocol + ": 摘要位置不对");
    assert.equal(all[all.length - 1].includes("NUDGE"), true, protocol + ": nudge 在最后");
  });
}
