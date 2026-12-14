// 已完成的 compress 轮退出视图（摘要块之间不再夹着写摘要的长思考）——droppedCompressTurns 的边界：
// 谁算「已完成」、退出时带上谁、哪些思考必须留下。
// 四个协议的写回结果见 acp-protocols-parallel.test.js 与 acp.test.js。
import { test } from "node:test";
import assert from "node:assert/strict";
import { callKeyOfContent, droppedCompressTurns } from "../switchman.acp.index.js";

const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
const META = new Set([COMPRESS]);
let seq = 0;

/** 手工搭核心消息（形状见 switchman.acp.message.js） */
const core = {
  user: (text) => ({ id: "u" + seq++, role: "user", contentType: "text", text }),
  draft: (text) => ({ id: "r" + seq++, role: "assistant", contentType: "reasoning", text }),
  /** Responses 协议的推理条目：不透明核心 */
  opaqueDraft: (text) => ({ id: "o" + seq++, role: "assistant", contentType: "opaque", text, opaque: "reasoning" }),
  opaqueSig: () => ({ id: "o" + seq++, role: "assistant", contentType: "opaque", text: "", opaque: "thoughtSignature" }),
  call: (id, content) => ({ id: "t" + seq++, role: "assistant", contentType: "tool-call", toolName: COMPRESS, toolCallId: id, text: JSON.stringify({ content }), input: { content } }),
  plainCall: (id, name) => ({ id: "t" + seq++, role: "assistant", contentType: "tool-call", toolName: name, toolCallId: id, text: "{}", input: {} }),
  result: (id, text = "[Compressed]") => ({ id: "x" + seq++, role: "user", contentType: "tool-result", toolName: COMPRESS, toolCallId: id, text }),
  /** 带图片的工具结果（Anthropic）：不透明核心 */
  opaqueResult: (id) => ({ id: "x" + seq++, role: "user", contentType: "opaque", text: "", opaque: "tool_result", toolCallId: id, toolName: COMPRESS }),
};
const ids = (messages, dropped) => messages.filter((m) => dropped.has(m.id)).map((m) => m.id);
const block = (blockId, content, active = true) => ({ blockId, callKey: callKeyOfContent({ content }), active });
const contentA = "m00001–m00002\n" + "A".repeat(200);
const contentB = "m00003–m00004\n" + "B".repeat(200);
const contentC = "m00005–m00006\n" + "C".repeat(200);

test("有块承接的调用整轮退出：调用 + 结果 + 写摘要的思考；被更新一次调用取代的旧调用同样退出", () => {
  const messages = [
    core.user("q"),
    core.draft("DRAFT_A"), core.call("call_a", contentA), core.result("call_a"),
    core.user("ok1"),
    core.draft("DRAFT_B"), core.call("call_b", contentB), core.result("call_b"),
    core.user("ok2"),
  ];
  // 只有 b1（承接 call_a）；call_b 是最新一次且没有块 → 留着
  const state = { blocks: [block("b1", contentA)] };
  const dropped = droppedCompressTurns(messages, META, state);
  const a = messages.filter((m) => m.toolCallId === "call_a" || m.text === "DRAFT_A");
  const b = messages.filter((m) => m.toolCallId === "call_b" || m.text === "DRAFT_B");
  assert.deepEqual(ids(messages, dropped).sort(), a.map((m) => m.id).sort());
  for (const m of b) assert.equal(dropped.has(m.id), false, "没有块的最新一次调用连思考一起留着：" + m.id);
  // 两次都有块承接：两轮都退出
  const both = { blocks: [block("b1", contentA), block("b2", contentB)] };
  assert.equal(droppedCompressTurns(messages, META, both).size, 6);
  // 两次都没有块：旧的被取代退出，最新的留着
  assert.equal(droppedCompressTurns(messages, META, { blocks: [] }).size, 3);
});

test("带图片的工具结果（不透明核心）跟着调用一起退出，不留没有结果的调用", () => {
  const messages = [core.call("call_a", contentA), core.opaqueResult("call_a"), core.call("call_b", contentB)];
  const dropped = droppedCompressTurns(messages, META, { blocks: [] });
  assert.deepEqual(ids(messages, dropped), [messages[0].id, messages[1].id]);
});

test("这一段 assistant 核心里还有别的调用留在视图时，思考不动（带工具调用的 assistant 轮必须带着自己的思考）", () => {
  const messages = [core.draft("DRAFT_SHARED"), core.plainCall("call_x", "Read"), core.call("call_a", contentA), core.result("call_x", "read ok"), core.result("call_a")];
  const dropped = droppedCompressTurns(messages, META, { blocks: [block("b1", contentA)] });
  assert.deepEqual(ids(messages, dropped), [messages[2].id, messages[4].id], "只退出 compress 的调用和结果");
  // 同一段里是待重试的 compress 调用：旧调用退出，思考同样留着
  const retry = [core.draft("DRAFT_TWO"), core.call("call_a", contentA), core.call("call_b", contentB), core.result("call_a"), core.result("call_b")];
  const dropped2 = droppedCompressTurns(retry, META, { blocks: [] });
  assert.deepEqual(ids(retry, dropped2), [retry[1].id, retry[3].id]);
});

test("Responses 的推理条目（不透明核心 reasoning）算思考；带签名的 part 不算，永远不动", () => {
  const messages = [core.opaqueDraft("DRAFT_O"), core.call("call_a", contentA), core.opaqueSig(), core.result("call_a"), core.call("call_b", contentB)];
  const dropped = droppedCompressTurns(messages, META, { blocks: [] });
  assert.deepEqual(ids(messages, dropped), [messages[0].id, messages[1].id, messages[3].id]);
});

test("activeIds 给定时只认这些块的调用；不给时已停用的块（expand 之后）也算已承接", () => {
  const messages = [core.draft("DRAFT_A"), core.call("call_a", contentA), core.result("call_a")];
  const state = { blocks: [block("b1", contentA, false)] };
  assert.equal(droppedCompressTurns(messages, META, state).size, 3, "块被停用后调用照样退出：原文已回到视图，这份调用参数只是它的一份副本");
  assert.equal(droppedCompressTurns(messages, META, state, new Set(["b1"])).size, 3);
  assert.equal(droppedCompressTurns(messages, META, state, new Set(["b9"])).size, 0, "那一步还没有这个块：调用照旧留着");
  assert.equal(droppedCompressTurns(messages, new Set(["Bash"]), state).size, 0, "不是压缩工具的调用不动");
  assert.deepEqual([...droppedCompressTurns([], META, state)], []);
});

test("被取代的调用退出后，最新一次调用的判断不受影响：再压一次，只剩最新一轮", () => {
  const messages = [core.draft("DRAFT_A"), core.call("call_a", contentA), core.result("call_a"), core.draft("DRAFT_B"), core.call("call_b", contentB), core.result("call_b"), core.draft("DRAFT_C"), core.call("call_c", contentC), core.result("call_c")];
  assert.deepEqual(ids(messages, droppedCompressTurns(messages, META, { blocks: [block("b1", contentA), block("b2", contentB)] })), messages.slice(0, 6).map((m) => m.id));
});
