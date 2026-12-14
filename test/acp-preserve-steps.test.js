// 摘要内核：按步留尾（preserveRecentSteps，默认 3）。
// 折叠只覆盖「最近 N 步之前」的前沿；最近 N 步（一步 = 模型一次输出所在的原子，含思考、工具调用与工具结果）
// 连同其后的用户消息原样保留。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAcpConfig,
  initialAcpState,
  processTurn,
  applyCompression,
  anthropicToCore,
  renderNudgeText,
  computeAtomIds,
  SUMMARY_HEADER,
} from "../switchman.acp.index.js";
import { computeProtection, recentStepsFrom } from "../switchman.acp.protect.js";
import { numericRefOf } from "../switchman.acp.message.js";
import { assignRefs } from "../switchman.acp.refs.js";
import { toolText } from "./fixtures.js";

const LIMIT = 500000;
const COMPRESS_TOOL = "mcp__plugin_switchman_switchman-zcode__compress";
const META = new Set([COMPRESS_TOOL]);

/** 一段对话：首条用户消息 + turns 轮工具往返（每轮结果约 size token）+ 结尾一条用户消息 */
function body(turns, size) {
  const messages = [{ role: "user", content: "first user task: build the thing" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "Bash", input: { command: "echo " + i } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, content: toolText(size, "t" + i) }] });
  }
  messages.push({ role: "user", content: "latest question" });
  return {
    model: "test-model",
    max_tokens: 1000,
    system: [{ type: "text", text: "sys" }],
    messages,
    tools: [{ name: COMPRESS_TOOL, description: "x", input_schema: { type: "object" } }],
  };
}

/** 跑一遍 processTurn（usage 口径的 token 数），结果里附带核心消息 */
function run(b, state, tokenCount, config) {
  const { cores } = anthropicToCore(b);
  const r = processTurn({ messages: cores, state, config: config || resolveAcpConfig({}), limit: LIMIT, tokenCount, tokenCountSource: "usage", compressToolName: COMPRESS_TOOL });
  return Object.assign(r, { cores });
}

/** 范围列表 → ["m00001–m00054", …] */
const spans = (ranges) => ranges.map((x) => x.startRef + "–" + x.endRef);

/** 手工搭核心消息：每项 [u|a|s, t|c|r, toolCallId?]；首条固定（BLOCKED），其余依次编号 */
function hand(specs) {
  const roles = { u: "user", a: "assistant", s: "system" };
  const types = { t: "text", c: "tool-call", r: "tool-result" };
  const state = initialAcpState();
  const cores = specs.map((s, i) => ({ id: "x" + i, role: roles[s[0]], contentType: types[s[1]], text: "x", toolCallId: s[2] }));
  assignRefs(cores, state, (i) => i === 0);
  const visible = [];
  for (let i = 0; i < cores.length; i++) {
    const ref = numericRefOf(state, cores[i]);
    if (ref) visible.push({ i, ref, tokens: 1 });
  }
  return { cores, state, visible, atomIds: computeAtomIds(cores) };
}

// 首条用户消息 + 步 A（单调用）+ 步 B（一次输出里并行三个调用）+ 步 C（纯文本回复）+ 结尾提问
const DIALOG = [
  ["u", "t"],
  ["a", "c", "a"],
  ["u", "r", "a"],
  ["u", "t"], // 用户插话：紧跟工具结果，并入步 A 的原子
  ["a", "c", "b1"],
  ["a", "c", "b2"],
  ["a", "c", "b3"],
  ["u", "r", "b1"],
  ["u", "r", "b2"],
  ["u", "r", "b3"],
  ["u", "t"], // 用户插话：并入步 B 的原子
  ["a", "t"],
  ["u", "t"],
];

test("preserveRecentSteps 默认 3；配置夹取到 0~1000 的整数，非法值回默认", () => {
  assert.equal(resolveAcpConfig({}).preserveRecentSteps, 3);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: 0 }).preserveRecentSteps, 0);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: -5 }).preserveRecentSteps, 0);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: 5000 }).preserveRecentSteps, 1000);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: 2.6 }).preserveRecentSteps, 3);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: "2" }).preserveRecentSteps, 2);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: "abc" }).preserveRecentSteps, 3);
  assert.equal(resolveAcpConfig({ preserveRecentSteps: NaN }).preserveRecentSteps, 3);
});

test("recentStepsFrom：从结尾数 N 步（一步 = 含 assistant 消息的原子）并回到该步起点；不足 N 步返回 0", () => {
  const { cores, state, visible, atomIds } = hand(DIALOG);
  // visible 下标：0 步 A 的调用 … 3 步 B 的第一个调用 … 10 步 C … 11 结尾提问
  assert.equal(recentStepsFrom(cores, atomIds, visible, 1), 10, "最近 1 步 = 步 C");
  assert.equal(recentStepsFrom(cores, atomIds, visible, 2), 3, "最近 2 步从步 B 的第一个调用起（并行调用算一步）");
  assert.equal(recentStepsFrom(cores, atomIds, visible, 3), 0, "最近 3 步从步 A 起");
  assert.equal(recentStepsFrom(cores, atomIds, visible, 9), 0, "不足 N 步：已有的步全部保护");

  const one = computeProtection(cores, state, resolveAcpConfig({ preserveRecentSteps: 1 }), atomIds);
  assert.deepEqual([...one.refs], ["m00011", "m00012"], "步 C 及其后的结尾提问");
  assert.deepEqual(one.atomProtected, [false, false, false, true, true]);
  const two = computeProtection(cores, state, resolveAcpConfig({ preserveRecentSteps: 2 }), atomIds);
  assert.equal(two.refs.has("m00004"), true, "步 B 的调用受保护");
  assert.equal(two.refs.has("m00010"), true, "夹在其中的用户插话一并留下");
  assert.equal(two.refs.has("m00003"), false, "步 A 的内容不保护");
  const off = computeProtection(cores, state, resolveAcpConfig({ preserveRecentSteps: 0 }), atomIds);
  assert.equal(off.refs.size, 0);

  // 已被摘要块盖住的步不数：步 C 被盖住后，最近 1 步变成步 B
  state.blocks.push({ blockId: "b1", active: true, effectiveMessageIds: ["x11"] });
  const afterFold = computeProtection(cores, state, resolveAcpConfig({ preserveRecentSteps: 1 }), atomIds);
  assert.equal(afterFold.refs.has("m00004"), true);
  assert.equal(afterFold.refs.has("m00001"), false);
});

test("保护步数可配：preserveRecentSteps: 5 时第 26~30 轮留下，可压缩前沿止于它之前", () => {
  const r = run(body(30, 200), initialAcpState(), 30000, resolveAcpConfig({ preserveRecentSteps: 5 }));
  assert.deepEqual(spans(r.decision.protectedRanges), ["m00051–m00061"]);
  assert.deepEqual(spans(r.ranges.compressible), ["m00001–m00050"]);
});

test("不足 N 步时已有的步全部保护：没有可压缩范围，硬折被拒且状态不变", () => {
  const state = initialAcpState();
  const b = body(2, 2000);
  const r = run(b, state, 30000);
  assert.deepEqual(spans(r.decision.protectedRanges), ["m00001–m00005"]);
  assert.equal(r.ranges.compressible.length, 0);
  const before = JSON.stringify(state);
  const out = applyCompression({ state, messages: r.cores, ranges: [{ startId: "m00001", endId: "m00002", summary: "S".repeat(300) }], config: resolveAcpConfig({}), metaToolNames: META, callKey: "c_few", now: 1 });
  assert.equal(out.outcome, "refused");
  assert.match(out.result, /Nothing foldable/);
  assert.equal(JSON.stringify(state), before);
});

test("compress 元调用不计为步：它前面的那一轮仍是最近一步", () => {
  const b = body(1, 600);
  // 在结尾提问前插入一次已完成的 compress 调用（调用本身 BLOCKED，不占编号）
  const call = { role: "assistant", content: [{ type: "tool_use", id: "cc", name: COMPRESS_TOOL, input: { content: "m00001–m00002\n" + "S".repeat(200) } }] };
  const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "cc", content: "[Compressed m00001–m00002 → 1 block(s), ~10 tokens saved.]" }] };
  b.messages.splice(3, 0, call, result);
  const config = resolveAcpConfig({ preserveRecentSteps: 1 });
  const state = initialAcpState();
  const r = run(b, state, 30000, config);
  // cores：0 首条用户消息、1~2 工具往返、3 compress 调用、4 compress 结果、5 结尾提问
  assert.equal(state.messageRefs.byRaw[r.cores[3].id], "BLOCKED", "compress 调用本身不占编号");
  assert.equal(state.messageRefs.byRaw[r.cores[4].id], "BLOCKED", "compress 的结果同样不占编号");
  const p = computeProtection(r.cores, state, config, computeAtomIds(r.cores));
  assert.deepEqual([...p.refs].sort(), ["m00001", "m00002", "m00003"], "最近 1 步是前面的工具往返，其后的一切都留下");
  assert.equal(r.ranges.compressible.length, 0);
});

test("范围伸进保护尾：截断到保护尾之前并给出说明，仍算 applied；视图里保护尾原样可见", () => {
  const state = initialAcpState();
  const b = body(40, 1200);
  const config = resolveAcpConfig({});
  run(b, state, 100000, config);
  const { cores } = anthropicToCore(b);
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: "m00001", endId: "m00081", summary: "S".repeat(400) }], config, metaToolNames: META, callKey: "c_tail", now: 1 });
  assert.equal(out.outcome, "applied", out.result);
  assert.equal(out.blocks[0].startRef, "m00001");
  assert.equal(out.blocks[0].endRef, "m00074", "最近 3 步（第 38~40 轮，m00075 起）不折");
  assert.ok(out.ranges[0].notes.length > 0, "截断要给出说明");
  assert.match(out.ranges[0].notes[0], /protected/);
  const r = run(b, out.state, 60000, config);
  const summary = r.view.find((v) => v.synthetic === "summary");
  assert.ok(summary && summary.text.startsWith(SUMMARY_HEADER), "视图里有摘要");
  assert.equal(r.view.indexOf(summary), 1, "摘要落在第一条被盖住的消息处");
  // 视图只给工具结果与用户消息挂标签（工具调用消息不带），留下的是 m00076、m00078、m00080、m00081
  const visible = r.view.filter((v) => v.tag).map((v) => v.tag.match(/>(m\d+)</)[1]);
  assert.deepEqual(visible, ["m00076", "m00078", "m00080", "m00081"]);
});

test("只折前沿的一部分仍被拒：拒绝信息点明完整前沿（止于保护尾之前）", () => {
  const state = initialAcpState();
  const b = body(40, 1200);
  const config = resolveAcpConfig({});
  run(b, state, 100000, config);
  const { cores } = anthropicToCore(b);
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: "m00001", endId: "m00040", summary: "S".repeat(400) }], config, metaToolNames: META, callKey: "c_partial", now: 1 });
  assert.equal(out.outcome, "refused");
  assert.match(out.result, /ENTIRE frontier range m00001–m00074 without gaps or partial ranges/);
});

test("T1 nudge：范围行与指令都止于保护尾之前，并说明保留的步不折", () => {
  // 会话刚开始时增长从 0 起算，要 usage ≥ minContextLimitPct（45%）才过冷启动门
  const r = run(body(60, 1500), initialAcpState(), 250000);
  assert.equal(r.decision.shouldInject, true, r.decision.reason);
  assert.equal(r.decision.tier, 1);
  const text = renderNudgeText(r.decision, { toolName: COMPRESS_TOOL }).text;
  assert.match(text, /m00001–m00114/, "前沿止于第 57 轮的结果");
  assert.match(text, /up to the preserved recent steps/);
  assert.doesNotMatch(text, /m00115–m00121/);
});
