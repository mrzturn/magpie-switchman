// 摘要压缩 × 四个协议（五）：并行工具调用（一次 assistant 发起多个调用、多个结果）的折叠与原子完整性，
// 以及已完成的 compress 轮（思考 + 调用 + 结果）在四个协议里都整个退出视图、待重试的最新一次调用原样保留。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn, applyCompression, callKeyOfContent, SUMMARY_HEADER } from "../switchman.acp.index.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { render, texts, toolText, PROTOCOLS } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const LIMIT = 500000;
const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
// 小夹具专测并行调用与 compress 轮：关掉按步留尾（preserveRecentSteps: 0），留尾行为见 acp-preserve-steps.test.js
const CONFIG = resolveAcpConfig({ minCompressRange: 0, preserveRecentMessages: 1, preserveRecentTokens: 0, preserveRecentSteps: 0, appendOnly: false });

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

/** 给第 seq 次调用（render 编的序号，如 "003"）所在的那一轮补一段模型思考；思考在四种协议里的位置各不相同 */
function withDraft(body, protocol, seq, draft) {
  const id = (protocol === "anthropic" ? "toolu_" : "call_") + seq;
  const hasCall = (c) => c.id === id;
  if (protocol === "anthropic") {
    for (const m of body.messages) if (Array.isArray(m.content) && m.content.some((c) => c.type === "tool_use" && hasCall(c))) m.content.unshift({ type: "thinking", thinking: draft, signature: "sig_" + seq });
  } else if (protocol === "chat") {
    for (const m of body.messages) if (Array.isArray(m.tool_calls) && m.tool_calls.some(hasCall)) m.reasoning_content = draft;
  } else if (protocol === "responses") {
    for (let i = 0; i < body.input.length; i++) {
      if (body.input[i] && body.input[i].call_id === id) {
        body.input.splice(i, 0, { type: "reasoning", id: "rs_" + seq, summary: [{ type: "summary_text", text: draft }], encrypted_content: "enc_" + seq });
        break;
      }
    }
  } else {
    for (const c of body.contents) if (Array.isArray(c.parts) && c.parts.some((p) => p.functionCall && hasCall(p.functionCall))) c.parts.unshift({ text: draft, thought: true });
  }
  return body;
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

  test(`${protocol}：已完成的 compress 轮（思考 + 调用 + 结果）整个退出视图，待重试的最新一次调用连思考一起原样保留`, () => {
    const content1 = "m00001–m00002\n" + "A".repeat(200);
    const content2 = "m00003–m00004\n" + "B".repeat(200);
    const content3 = "m00005–m00006\n" + "C".repeat(200);
    const resultOf = (span) => "[Compressed m0000" + span + " → 1 block(s), ~100 tokens saved.]";
    const rejected = "No blocks created.\nErrors:\n- Nothing foldable.";
    const script = [
      { user: "q" },
      { tool: "Bash", input: { command: "s1" }, result: toolText(300, "s1") },
      { tool: "Bash", input: { command: "s2" }, result: toolText(300, "s2") },
      { tool: COMPRESS, input: { content: content1 }, result: resultOf("1–2") },
      { assistant: "ok1" },
      { tool: COMPRESS, input: { content: content2 }, result: resultOf("3–4") },
      { assistant: "ok2" },
      // 还没有块的一次调用（失败或待定）
      { tool: COMPRESS, input: { content: content3 }, result: rejected },
      { assistant: "ok3" },
    ];
    let body = render(script, protocol);
    body = withDraft(body, protocol, "003", "DRAFT_ONE");
    body = withDraft(body, protocol, "004", "DRAFT_TWO");
    body = withDraft(body, protocol, "005", "DRAFT_THREE");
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
    // 只剩待重试的那一次调用，参数原样
    assert.deepEqual(compressArgsOf(out, protocol), [content3], protocol + ": 已完成的调用不再发送");
    const all = texts(out, protocol);
    assert.equal(all.some((t) => t.includes(resultOf("1–2"))) || all.some((t) => t.includes(resultOf("3–4"))), false, protocol + ": 已完成调用的结果不再发送");
    assert.equal(all.some((t) => t.includes(rejected)), true, protocol + ": 待重试调用的结果留着");
    // 写摘要的思考随这一轮退出；待重试那一轮的思考留着（带工具调用的 assistant 轮必须带着自己的思考）
    const flat = JSON.stringify(out);
    assert.equal(flat.includes("DRAFT_ONE") || flat.includes("DRAFT_TWO"), false, protocol + ": 写摘要的思考一并退出");
    assert.equal(flat.includes("DRAFT_THREE"), true, protocol + ": 待重试那一轮的思考留着");
    for (const kept of ["ok1", "ok2", "ok3"]) assert.equal(all.some((t) => t.includes(kept)), true, protocol + ": " + kept + " 应当留着");
    // 摘要本身在视图里（由块渲染）
    assert.equal(all.some((t) => t.includes(SUMMARY_HEADER) && t.includes("A".repeat(200))), true, protocol + ": b1 的摘要应在视图里");
    assert.equal(all.some((t) => t.includes(SUMMARY_HEADER) && t.includes("B".repeat(200))), true, protocol + ": b2 的摘要应在视图里");
  });

  test(`${protocol}：compress 调用与普通调用同在一轮时，只摘掉 compress 的调用和结果——普通调用、它的结果与这一轮的思考都留着`, () => {
    const content = "m00003–m00004\n" + "N".repeat(200);
    const result = "[Compressed m00003–m00004 → 1 block(s), ~100 tokens saved.]";
    const script = [
      { user: "q" },
      { tool: "Bash", input: { command: "s0" }, result: toolText(300, "s0") },
      {
        calls: [
          { tool: "Read", input: { file_path: "n.js" }, result: toolText(300, "n1") },
          { tool: COMPRESS, input: { content }, result },
        ],
      },
      { user: "latest" },
    ];
    // 普通调用是第 2 次调用，compress 是第 3 次：思考挂在这一轮上
    const body = withDraft(render(script, protocol), protocol, "003", "DRAFT_SHARED");
    const { cores, slots } = toCore(protocol, body);
    const state = initialAcpState();
    const turn = (st) => processTurn({ messages: cores, state: st, config: CONFIG, limit: LIMIT, tokenCount: 10000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
    turn(state);
    const refOf = (tag) => state.messageRefs.byRaw[cores.find((c) => c.text.includes(tag + " 000001")).id];
    const a = applyCompression({ state, messages: cores, ranges: [{ startId: refOf("s0"), endId: refOf("s0"), summary: "S".repeat(200) }], config: CONFIG, metaToolNames: new Set([COMPRESS]), callKey: callKeyOfContent({ content }), now: 1 });
    assert.equal(a.outcome, "applied", a.result);
    const out = applyViewOf(protocol, body, cores, slots, turn(a.state).view, {});
    assertStillValid(out, protocol, body, protocol);
    assert.deepEqual(compressArgsOf(out, protocol), [], protocol + ": compress 调用不再发送");
    const all = texts(out, protocol);
    assert.equal(all.some((t) => t.includes(result)), false, protocol + ": compress 的结果不再发送");
    assert.equal(all.some((t) => t.includes("n1 000001")), true, protocol + ": 同一轮的普通调用的结果留着");
    assert.equal(JSON.stringify(out).includes("DRAFT_SHARED"), true, protocol + ": 这一轮还有别的调用，思考留着");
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

test("chat：compress 调用与推理被摘掉后，同一条消息里的正文、图片零件与别的调用原样保留，不留没有结果的调用", () => {
  const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
  const contentA = "m00001–m00002\n" + "A".repeat(200);
  const contentB = "m00003–m00004\n" + "B".repeat(200);
  const contentD = "m00005–m00006\n" + "D".repeat(200);
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
  const body = {
    model: "gpt-5",
    messages: [
      { role: "user", content: "q" },
      // 1) 字符串正文 + 调用 + 推理：正文留着，调用与推理从这条消息上摘掉
      { role: "assistant", content: "compressing", reasoning_content: "DRAFT_A", tool_calls: [call("call_a", COMPRESS, { content: contentA })] },
      { role: "tool", tool_call_id: "call_a", content: "[Compressed A]" },
      // 2) 数组正文（图片）+ compress 调用 + 普通调用 + 推理：compress 排在第 2 个（槽位 -1-1，以前和推理字段的槽位重合），图片、普通调用、推理都留着
      { role: "assistant", content: [image], reasoning_content: "DRAFT_B", tool_calls: [call("call_b", COMPRESS, { content: contentB }), call("call_c", "Read", { file_path: "n.js" })] },
      { role: "tool", tool_call_id: "call_b", content: "[Compressed B]" },
      { role: "tool", tool_call_id: "call_c", content: "read result" },
      // 3) 还没有结果的最新一次调用（待重试）：整条消息原样
      { role: "assistant", content: null, reasoning_content: "DRAFT_D", tool_calls: [call("call_d", COMPRESS, { content: contentD })] },
    ],
  };
  const { cores, slots } = toCore("chat", body);
  const view = processTurn({ messages: cores, state: initialAcpState(), config: CONFIG, limit: LIMIT, tokenCount: 10000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false }).view;
  const out = applyViewOf("chat", body, cores, slots, view, {});
  assertStillValid(out, "chat", body, "chat");
  const flat = JSON.stringify(out.messages);
  assert.equal(flat.includes("DRAFT_A"), false, "被取代的调用所在的那条消息只剩正文：推理摘掉");
  assert.equal(flat.includes("DRAFT_B"), true, "同一条消息里还有普通调用：推理留着");
  assert.equal(flat.includes("DRAFT_D"), true, "待重试的最新一次调用原样保留");
  assert.equal(flat.includes("[Compressed A]") || flat.includes("[Compressed B]"), false, "被取代的调用与结果都不再发送");
  assert.deepEqual(compressArgsOf(out, "chat"), [contentD]);
  const first = out.messages.find((m) => typeof m.content === "string" && m.content.includes("compressing"));
  assert.equal(first.tool_calls, undefined, "没有结果的调用不能留在消息上");
  assert.equal(first.reasoning_content, undefined);
  const shared = out.messages.find((m) => Array.isArray(m.tool_calls) && m.tool_calls.some((tc) => tc.id === "call_c"));
  assert.deepEqual(shared.tool_calls.map((tc) => tc.id), ["call_c"], "只摘掉 compress 那一个调用");
  assert.equal(shared.reasoning_content, "DRAFT_B");
  assert.deepEqual(shared.content, [image]);
});
