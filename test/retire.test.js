// compress 失败后的「模仿死循环」修复：
//   模型写新调用时照着视图里最近的例子学。旧调用若被整段换成短指针，一次失败之后，
//   后面的调用就会连着抄指针、连着报「No ranges found」。所以：例子保留范围头（见 acp.test.js），
//   真抄了指针的调用在解析与执行两侧都被明确拒绝，并指回 acp_status。
import { test } from "node:test";
import assert from "node:assert/strict";
import { RETIRED_MARK, isRetiredPointer, parseCompressArgs } from "../switchman.acp.parse.js";
import { applyCompression, initialAcpState, resolveAcpConfig, processTurn, anthropicToCore } from "../switchman.acp.index.js";

const POINTER = RETIRED_MARK + " — summary kept in block b1. Use acp_status / decompress to recall.";

test("isRetiredPointer：只认「整段就是指针」的摘要，正文里提到指针的不算", () => {
  assert.equal(isRetiredPointer(POINTER), true);
  assert.equal(isRetiredPointer("  " + POINTER + "  "), true);
  assert.equal(isRetiredPointer(POINTER + "\n" + "S".repeat(300)), false);
  assert.equal(isRetiredPointer("The user asked to fold the retired call " + RETIRED_MARK + " and continue."), false);
  assert.equal(isRetiredPointer(""), false);
  assert.equal(isRetiredPointer(undefined), false);
});

test("照抄短指针的 compress：解析侧明确拒绝，不再报含糊的 No ranges found", () => {
  const only = parseCompressArgs({ content: POINTER });
  assert.equal(only.ok, false);
  assert.match(only.error, /retired compress call/);
  assert.match(only.error, /acp_status/);
  // 指针前带了范围头（视图里保留下来的形态）也一样
  const headed = parseCompressArgs({ content: "m00003–m00004 topic\n" + POINTER });
  assert.equal(headed.ok, false);
  assert.match(headed.error, /retired compress call/);
  // 什么都没写仍然是原来的提示
  const empty = parseCompressArgs({ content: "   " });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /No ranges found/);
  // 正文是真摘要（哪怕开头提到指针）：照常接受
  const real = parseCompressArgs({ content: "m00003–m00004 topic\n" + POINTER + "\n" + "S".repeat(300) });
  assert.equal(real.ok, true);
  assert.equal(real.ranges.length, 1);
  assert.equal(real.ranges[0].startId, "m00003");
});

test("照抄短指针的 compress：执行侧按范围报错，不会建出重复的块", () => {
  const body = { messages: [{ role: "user", content: "first task" }, { role: "assistant", content: [{ type: "text", text: "U".repeat(2000) }] }] };
  const state = initialAcpState();
  const cores = anthropicToCore(body).cores;
  const config = resolveAcpConfig({ minCompressRange: 0, preserveRecentMessages: 0, preserveRecentTokens: 0 });
  processTurn({ messages: cores, state, config, limit: 200000, tokenCount: 1000, tokenCountSource: "usage", compressToolName: null, injectNudge: false });
  const ref = state.messageRefs.byRaw[cores[1].id];
  assert.ok(ref, "助手消息应已领到 ref");
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: ref, endId: ref, summary: POINTER }], config, metaToolNames: new Set(), callKey: "c_retired", now: 1000 });
  assert.equal(out.blocksCreated, 0);
  assert.notEqual(out.outcome, "applied");
  assert.match(out.result, /retired-call pointer/);
  assert.equal(outcomeLeavesStateAlone(out), true);
});

/** 一个范围都没成功时 applyCompression 不返回新状态：原状态对象必须原封不动 */
function outcomeLeavesStateAlone(out) {
  return out.state === undefined;
}
