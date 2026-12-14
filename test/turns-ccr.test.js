// 「这一步新折的」只认视图里看得见的桩：
//   CCR 每个请求都会把旧桩重新套上，而且被摘要块盖住的消息也在 plan.applied 里——
//   它们不在模型的上下文中，不算事件；否则每一步都会把同一批折叠重复记成「新折的」。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderStub } from "../switchman.stub.js";
import { journalTurn, ledgerOf, parseTurns, resetTurnCaches, TURNS_FILE } from "../switchman.turns.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-ccr-"));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  resetTurnCaches();
});

const fileIn = (root, ...parts) => {
  const p = path.resolve(root, ...parts);
  assert.ok(p.startsWith(path.resolve(root) + path.sep), "越界路径: " + p);
  return p;
};

const stub = renderStub({
  what: "tool result Bash",
  tokens: 6438,
  ref: "ab12cd34",
  text: Array.from({ length: 40 }, (_, i) => "line " + i + " " + "x".repeat(60)).join("\n"),
  archive: "/tmp/archive/ab12cd34.txt",
  head: 2,
  tail: 1,
  maxChars: 200,
});
const stubbed = { id: "r1", role: "user", contentType: "tool-result", toolName: "Bash", toolCallId: "c1", text: stub.text, src: 0 };
const state = { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {} };
const decision = { breakdown: { t1Eff: 0, t2Pen: 0, t3Pen: 0 }, growthSinceReference: 0, growthFloor: 0, tierThresholds: { 1: 50000, 2: 75000, 3: 75000 } };
const applied = [
  { ref: "hidden001", orig: 90000, what: "tool result Read" }, // 被摘要块盖住的那条
  { ref: "ab12cd34", orig: 6438, what: "tool result Bash" }, // 视图里看得见的那条
];

// before = 网关在请求开始时读到的状态里的块清单（新块此时已经在里面）
function step(view, fresh, at, before) {
  return journalTurn({
    dir: tmpDir,
    fresh,
    at,
    ms: 12,
    generation: fresh ? "new" : "continue",
    model: "zhipu/glm-5.4",
    protocol: "anthropic",
    limit: 500000,
    view,
    state,
    systemText: "sys",
    tools: [],
    nudgeText: "",
    contextTokens: 1000,
    tokenCountSource: "usage",
    messages: view.length,
    before: before || [],
    ccr: applied,
    nudge: null,
    decision,
  });
}

test("新折的只算视图里看得见的桩；被摘要块盖住的不计", () => {
  const first = step([stubbed], true, 1700000000000);
  assert.deepEqual(first.folds.map((f) => f.ref), ["ab12cd34"]);
  assert.deepEqual(first.ccr, [{ ref: "ab12cd34", orig: 6438, what: "tool result Bash" }]);
  // 下一步同一批折叠再次生效：不是新折的
  assert.deepEqual(step([stubbed], false, 1700000001000).ccr, []);
  // 进程重启过（内存缓存没了）：从文件里最后一条记录恢复，仍然知道它不是新折的
  resetTurnCaches();
  assert.deepEqual(step([stubbed], false, 1700000002000).ccr, []);
  // 桩被摘要块盖住后（视图里没有它）：哪怕 plan.applied 里还有它，也不记
  const hidden = step([], false, 1700000003000);
  assert.deepEqual(hidden.folds, []);
  assert.deepEqual(hidden.ccr, []);
  assert.equal(parseTurns(fs.readFileSync(fileIn(tmpDir, TURNS_FILE), "utf8")).turns.length, 4);
});

test("两次请求之间建的块、停用的块记在下一条记录里", () => {
  const block = { blockId: "b1", tier: 1, startRef: "m00001", endRef: "m00002", effectiveMessageIds: ["a", "b"], compressedTokens: 800, summaryTokens: 80, directBlockIds: [], active: true };
  // 模型在上一步响应里调用了 compress：是插件进程把新块写进状态，之后请求才到网关，
  // 所以网关在请求开始时读到的清单里已经有它——只有拿上一步记录里的清单比，才能认出它是新的
  state.blocks = [block];
  const made = step([], false, 1700000004000, ledgerOf(state));
  assert.deepEqual(made.events, [{ t: "block", id: "b1", tier: 1, from: "m00001", to: "m00002", n: 2, was: 800, tok: 80 }]);
  assert.deepEqual(made.blocks.map((b) => b.id), ["b1"]);
  // 没有变化的一步不记事件
  assert.deepEqual(step([], false, 1700000005000, ledgerOf(state)).events, []);
  // decompress(expand) 停用了块：清单里少了一项
  state.blocks = [];
  assert.deepEqual(step([], false, 1700000006000, ledgerOf(state)).events, [{ t: "expand", id: "b1" }]);
  // 会话重置后从零开始：不拿旧记录比
  assert.deepEqual(step([], true, 1700000007000).events, [{ t: "start" }]);
});
