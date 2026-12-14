// 摘要内核：触发阈值、分层、结构安全、确定性。
// 阈值用例直接对应用户要的规则：增长 ≥ 22.5K 且 T1 可压缩量 ≥ 50K 才发 T1 nudge。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveAcpConfig,
  initialAcpState,
  processTurn,
  applyCompression,
  parseCompressArgs,
  anthropicToCore,
  applyView,
  findAcpTools,
  buildCompressSystemPrompt,
  renderNudgeText,
  computeAtomIds,
  openSession,
  runCompress,
  runDecompress,
  runSearch,
  runStatus,
  collectContent,
  callKeyOfContent,
  SUMMARY_HEADER,
} from "../switchman.acp.index.js";
import { toolText } from "./fixtures.js";

const LIMIT = 500000;
const CONFIG = resolveAcpConfig({});
const COMPRESS_TOOL = "mcp__plugin_switchman_switchman-zcode__compress";

/** 一段对话：首条用户消息 + N 轮工具往返（每轮结果约 size token）+ 结尾一条用户消息 */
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

/** 跑一遍 processTurn（usage 口径的 token 数） */
function run(b, state, tokenCount, config, more) {
  const { cores } = anthropicToCore(b);
  return processTurn(Object.assign({ messages: cores, state, config: config || CONFIG, limit: LIMIT, tokenCount, tokenCountSource: "usage", compressToolName: COMPRESS_TOOL }, more || {}));
}

/** ref 或带标签的文本 → 序号 */
const refNumberOf = (ref) => Number(String(ref).match(/m(\d+)/)[1]);

/** 消息的块列表（字符串 content 视为一个 text 块） */
const blocksOf = (m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content);

/** 结构校验：角色交替；tool_result 必须紧跟在发出对应 tool_use 的 assistant 消息之后；消息非空 */
function validStructure(messages) {
  if (messages.length === 0) return false;
  let pending = new Set();
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || (typeof m.content !== "string" && !Array.isArray(m.content))) return false;
    const blocks = blocksOf(m);
    if (blocks.length === 0) return false;
    if (i > 0 && messages[i - 1].role === m.role) return false;
    if (m.role === "assistant") {
      for (const blk of blocks) if (blk.type === "tool_use") pending.add(blk.id);
    } else {
      for (const blk of blocks) {
        if (blk.type !== "tool_result") continue;
        if (!pending.has(blk.tool_use_id)) return false;
        pending.delete(blk.tool_use_id);
      }
    }
  }
  return pending.size === 0;
}

test("默认配置：增长门 22500、T1 门槛 50000、T2/T3 门槛 75000、压力线 75% / 95%", () => {
  assert.equal(Math.max(CONFIG.minGrowthFloor, Math.round(CONFIG.minGrowthRatio * CONFIG.growthCap)), 22500);
  assert.equal(CONFIG.growthCap, 50000);
  assert.equal(Math.round(CONFIG.growthCap * CONFIG.tier2GrowthMultiplier), 75000);
  assert.equal(CONFIG.maxContextLimitPct, 0.75);
  assert.equal(CONFIG.emergencyThresholdPct, 0.95);
  assert.equal(CONFIG.tiersEnabled, true);
});

test("refs：按进入顺序编号，首条用户消息与 compress 调用拿到 BLOCKED，且跨轮稳定", () => {
  const b = body(3, 100);
  const state = initialAcpState();
  run(b, state, 1000);
  const refs = state.messageRefs.byRaw;
  const { cores } = anthropicToCore(b);
  assert.equal(refs[cores[0].id], "BLOCKED", "首条用户消息固定不动");
  assert.deepEqual(
    cores.slice(1).map((c) => refs[c.id]),
    ["m00001", "m00002", "m00003", "m00004", "m00005", "m00006", "m00007"],
    "工具调用、结果、结尾用户消息依次编号",
  );
  // 下一轮：历史只追加，旧 ref 不变
  const before = Object.assign({}, refs);
  b.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c9", name: COMPRESS_TOOL, input: { content: "x" } }] });
  b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c9", content: "[ok]" }] });
  const r = run(b, state, 2000);
  for (const id of Object.keys(before)) assert.equal(state.messageRefs.byRaw[id], before[id]);
  const cores2 = anthropicToCore(b).cores;
  assert.equal(refs[cores2[cores2.length - 2].id], "BLOCKED", "compress 调用不占编号");
  assert.equal(refs[cores2[cores2.length - 1].id], "BLOCKED", "compress 的结果也不占编号");
  assert.equal(r.decision.shouldInject, false);
});

test("原子：工具调用与其结果同属一个原子，相邻同角色消息合并，不同轮次分开", () => {
  const cores = [
    { id: "a", role: "user", contentType: "text", text: "q" },
    { id: "b", role: "assistant", contentType: "reasoning", text: "think" },
    { id: "c", role: "assistant", contentType: "tool-call", toolCallId: "c1", toolName: "Bash", text: "{}" },
    { id: "d", role: "user", contentType: "tool-result", toolCallId: "c1", toolName: "Bash", text: "r" },
    { id: "e", role: "user", contentType: "text", text: "reminder" },
    { id: "f", role: "assistant", contentType: "tool-call", toolCallId: "c2", toolName: "Read", text: "{}" },
    { id: "g", role: "user", contentType: "tool-result", toolCallId: "c2", toolName: "Read", text: "r2" },
    { id: "h", role: "assistant", contentType: "text", text: "done" },
  ];
  assert.deepEqual(computeAtomIds(cores), [0, 1, 1, 1, 1, 2, 2, 3]);
});

test("触发：会话第一轮把基线钉在起点，此后增长 = 当前 − 起点", () => {
  const state = initialAcpState();
  const b = body(60, 1500);
  const first = run(b, state, 80000);
  assert.equal(first.decision.growthSinceReference, 0, "起点没有增长");
  assert.equal(state.nudge.lastPerMessageNudgeTokens, 80000);
  assert.equal(run(b, state, 100000).decision.growthSinceReference, 20000);
});

test("触发：增长不到 22500 不发 nudge，哪怕可压缩量已经很足", () => {
  const state = initialAcpState();
  const b = body(60, 1500);
  run(b, state, 80000);
  const r = run(b, state, 100000);
  assert.ok(r.ranges.effectiveTokens > 50000, "可压缩量已超过一个步长: " + r.ranges.effectiveTokens);
  assert.equal(r.decision.shouldInject, false);
  assert.equal(run(b, state, 102499).decision.shouldInject, false, "差 1 个 token 也不发");
});

test("触发：增长够了但 T1 可压缩量不到 50000 不发 nudge", () => {
  const state = initialAcpState();
  const b = body(20, 1500);
  run(b, state, 90000);
  const r = run(b, state, 120000);
  assert.ok(r.ranges.effectiveTokens < 50000, "可压缩量: " + r.ranges.effectiveTokens);
  assert.ok(r.decision.growthSinceReference >= 22500);
  assert.equal(r.decision.shouldInject, false);
});

test("触发：增长 ≥ 22500 且 T1 ≥ 50000 → 发 T1 nudge，并盖戳", () => {
  const state = initialAcpState();
  const b = body(60, 1500);
  run(b, state, 80000);
  const r = run(b, state, 102500);
  assert.equal(r.decision.shouldInject, true, r.decision.reason);
  assert.equal(r.decision.tier, 1);
  assert.equal(state.nudge.lastNudgeShownTokens, 102500);
  assert.equal(state.nudge.lastShownByTier[1], 102500);
  // nudge 在视图末尾，是一条合成的 user 消息
  assert.equal(r.view[r.view.length - 1].synthetic, "nudge");
  const text = renderNudgeText(r.decision, { toolName: COMPRESS_TOOL, protocol: "anthropic" }).text;
  assert.ok(text.includes(COMPRESS_TOOL), "nudge 里写的是工具的真实名字");
  assert.ok(/MANDATORY COMPRESSION REQUIRED/.test(text), "nudge 是强制总结指令");
  assert.ok(/m00001–m00121/.test(text), "nudge 里写明唯一必折前沿范围");
  assert.ok(text.includes("22.5K"), "nudge 里写明增长门");
});

test("触发：冷启动——上下文已用到 45% 且某层可压缩量达到一个步长时，首视也发", () => {
  const r = run(body(60, 1500), initialAcpState(), LIMIT * 0.46);
  assert.equal(r.decision.shouldInject, true, r.decision.reason);
  assert.equal(r.decision.tier, 1);
});

test("触发：强制挂起锁——发出 nudge 后未折叠则次轮立即追打并升级 tool_choice；清锁后按新锚点与水谷计增长", () => {
  const state = initialAcpState();
  const b = body(60, 1500);
  run(b, state, 80000);
  const first = run(b, state, 102500);
  assert.equal(first.decision.shouldInject, true);
  assert.equal(first.decision.overdue, false);
  assert.equal(first.decision.attempts, 1);
  assert.equal(first.decision.forceToolChoice, false, "escalate 首轮不改 tool_choice 保本轮缓存");
  assert.equal(state.nudge.pendingTier, 1);
  // 模型未折叠：即使增长不到 22.5K，次轮必须立刻强制追打并升级协议级 tool_choice
  const retry = run(b, state, 105000);
  assert.equal(retry.decision.shouldInject, true, "挂起未折时下一轮立即追打");
  assert.equal(retry.decision.overdue, true);
  assert.equal(retry.decision.attempts, 2);
  assert.equal(retry.decision.forceToolChoice, true, "次轮违抗后升级 tool_choice");
  // 若清空挂起锁（如手工重置或压缩完成），则恢复按增长门与水谷下移计增长
  state.nudge.pendingTier = null;
  state.nudge.pendingAttempts = 0;
  state.nudge.lastNudgeShownTokens = 102500;
  assert.equal(run(b, state, 110000).decision.shouldInject, false, "清锁后距上次 nudge 只增长了 7500");
  const again = run(b, state, 125000);
  assert.equal(again.decision.growthSinceReference, 22500);
  assert.equal(again.decision.shouldInject, true, "增长重新达到 22500");
  // 上下文回落（比如别的折叠生效）：清锁后锚点落到新的水谷，而不是钉在高位
  state.nudge.pendingTier = null;
  state.nudge.pendingAttempts = 0;
  run(b, state, 90000);
  assert.equal(state.nudge.lastNudgeShownTokens, 90000);
  assert.equal(run(b, state, 112500).decision.growthSinceReference, 22500);
});

test("触发：压力层——usage ≥ 75% 每轮都发；只有估算值时先等两轮", () => {
  const b = body(60, 1500);
  const state = initialAcpState();
  const r = run(b, state, LIMIT * 0.8);
  assert.equal(r.decision.shouldInject, true);
  assert.equal(r.decision.breakdown.overLimit, true);
  assert.equal(run(b, state, LIMIT * 0.8 + 500).decision.shouldInject, true, "压力带不看增长节奏");
  const s2 = initialAcpState();
  const est = (n) => run(b, s2, n, CONFIG, { tokenCountSource: "estimate" });
  assert.equal(est(LIMIT * 0.8).decision.reason, "pressure-deferred-no-usage-sample");
  assert.equal(est(LIMIT * 0.8).decision.shouldInject, false);
  assert.equal(est(LIMIT * 0.8).decision.shouldInject, true, "第三轮估算值就不再等了");
});

test("分层触发：T1 块的摘要攒够 T2 门槛且压得过 T1 可压缩量 → 发 T2 蒸馏 nudge", () => {
  // 把步长调小，这样三个几百 token 的摘要就够触发 T2（默认门槛是 75000 token）
  const cfg = resolveAcpConfig({ growthFloor: 20000, growthCap: 20000, tier2GrowthMultiplier: 0.05 });
  const b = body(60, 900);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  run(b, state, 100000, cfg);
  // 一轮工具往返占两个 ref（调用 + 结果）：60 轮 = m00001–m00120，全部折成三个 T1 块
  const t1 = applyCompression({
    state,
    messages: cores,
    ranges: [
      { startId: "m00001", endId: "m00040", topic: "A", summary: "A".repeat(3000) },
      { startId: "m00041", endId: "m00080", topic: "B", summary: "B".repeat(3000) },
      { startId: "m00081", endId: "m00120", topic: "C", summary: "C".repeat(3000) },
    ],
    config: cfg,
    metaToolNames: new Set(),
    now: 1,
  });
  assert.equal(t1.blocksCreated, 3, t1.result);
  // 压缩后基线重置：先钉一次水位，再看增长
  let st = t1.state;
  run(b, st, 130000, cfg);
  const r = run(b, st, 155000, cfg);
  assert.ok(r.decision.breakdown.t2Pen >= r.decision.tierThresholds[2], "T2 待蒸馏量: " + r.decision.breakdown.t2Pen + " 门槛 " + r.decision.tierThresholds[2]);
  assert.equal(r.decision.shouldInject, true, r.decision.reason);
  assert.equal(r.decision.tier, 2);
  const text = renderNudgeText(r.decision, { toolName: COMPRESS_TOOL, protocol: "anthropic" }).text;
  assert.ok(/TIER 2 DISTILLATION/.test(text));
  assert.ok(/b1/.test(text) && /b3/.test(text), "列出要蒸馏的块");
});

test("保护：默认保留结尾最近 3 步（关掉后不留尾），按条数/token 留尾仅保护尾端连续后缀、不在中段切出孤岛", () => {
  const rDefault = run(body(30, 200), initialAcpState(), 30000);
  // 默认 preserveRecentSteps=3：第 28~30 轮的调用与结果（m00055–m00060）连同其后的结尾用户消息（m00061）留下
  assert.deepEqual(rDefault.decision.protectedRanges.map((p) => [p.startRef, p.endRef]), [["m00055", "m00061"]]);
  assert.equal(rDefault.ranges.compressible.length, 1);
  assert.equal(rDefault.ranges.compressible[0].startRef, "m00001");
  assert.equal(rDefault.ranges.compressible[0].endRef, "m00054", "可压缩前沿止于保护尾之前");

  const rFlat = run(body(30, 200), initialAcpState(), 30000, resolveAcpConfig({ preserveRecentSteps: 0 }));
  assert.deepEqual(rFlat.decision.protectedRanges, [], "preserveRecentSteps=0 且 Messages/Tokens=0 时，不留未折尾巴");
  assert.equal(rFlat.ranges.compressible[0].endRef, "m00061");

  const tailCfg = resolveAcpConfig({ preserveRecentMessages: 3, preserveRecentTokens: 5000 });
  const rTail = run(body(30, 200), initialAcpState(), 30000, tailCfg);
  const protectedRanges = rTail.decision.protectedRanges;
  assert.equal(protectedRanges.length, 1, "只保护末尾连续后缀");
  assert.equal(protectedRanges[0].endRef, "m00061", "结尾的用户消息（第 61 号）受保护");
  for (const c of rTail.ranges.compressible) {
    for (const p of protectedRanges) assert.ok(c.endIndex < p.startIndex, "可压缩范围不应与受保护范围重叠");
  }
});

test("应用：T1 全前沿折叠后视图里被盖住的消息消失、原位出现摘要，回执给出节省量并清挂起锁", () => {
  const state = initialAcpState();
  const b = body(40, 1200);
  const { cores } = anthropicToCore(b);
  run(b, state, 100000);
  state.nudge.pendingTier = 1;
  state.nudge.pendingAttempts = 2;
  const out = applyCompression({
    state,
    messages: cores,
    // 默认留最近 3 步（第 38~40 轮，m00075 起），前沿到 m00074 为止
    ranges: [{ startId: "m00001", endId: "m00074", topic: "早期调研", summary: "S".repeat(400) }],
    config: CONFIG,
    metaToolNames: new Set([COMPRESS_TOOL]),
    callKey: "c_test",
    now: 1,
  });
  assert.equal(out.outcome, "applied", out.result);
  assert.equal(out.blocksCreated, 1);
  assert.equal(out.blocks[0].tier, 1);
  assert.equal(out.blocks[0].blockId, "b1");
  assert.match(out.result, /^\[Compressed m00001–m00074 → 1 block\(s\), ~[\d,]+ tokens saved\.\]$/);
  const r = run(b, out.state, 60000);
  const summary = r.view.find((v) => v.synthetic === "summary");
  assert.ok(summary, "视图里有摘要消息");
  assert.ok(summary.text.startsWith(SUMMARY_HEADER + " — 早期调研\n"));
  // 摘要位于第一条被盖住的消息处：它之前只有首条用户消息，其后是受保护的最近 3 步
  assert.equal(r.view.indexOf(summary), 1);
  for (const v of r.view) if (v.tag) assert.ok(refNumberOf(v.tag) > 74, "被盖住的消息不应可见");
  assert.equal(out.state.nudge.lastNudgeShownTokens, 0, "压缩成功后 nudge 锚点重置");
  assert.equal(out.state.nudge.pendingTier, null, "压缩成功后清除强制挂起锁");
  assert.equal(out.state.nudge.pendingAttempts, 0);
});

test("应用：原文总量不到 minCompressRange 被拒，且状态原样不动", () => {
  const state = initialAcpState();
  const b = body(10, 20);
  const { cores } = anthropicToCore(b);
  // 整段对话都很小（不到 5000 字符），覆盖完整前沿仍触发 minCompressRange 拒绝
  run(b, state, 60000, CONFIG);
  const before = JSON.stringify(state);
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: "m00001", endId: "m00021", summary: "S".repeat(200) }], config: CONFIG, metaToolNames: new Set(), now: 1 });
  assert.equal(out.outcome, "refused");
  assert.match(out.result, /too small/);
  assert.equal(JSON.stringify(state), before);
});

test("应用：显式开启软保护区时，范围碰到保护区就被截断到保护区之前并给出说明", () => {
  const b = body(30, 800);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  const tailCfg = resolveAcpConfig({ preserveRecentMessages: 3, preserveRecentTokens: 5000 });
  run(b, state, 60000, tailCfg);
  // 一路要到最后一条：结尾的软保护区不许折，范围在那里被截断且仍覆盖了全部非保护前沿
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: "m00001", endId: "m00060", summary: "S".repeat(300) }], config: tailCfg, metaToolNames: new Set(), now: 1 });
  assert.equal(out.outcome, "applied", out.result);
  const end = refNumberOf(out.blocks[0].endRef);
  assert.ok(end < 60 && end >= 40, "截断后的终点落在保护区之前: " + out.blocks[0].endRef);
  assert.ok(out.ranges[0].notes.length > 0, "截断要给出说明");
  assert.match(out.ranges[0].notes[0], /protected/);
  // 被折的消息之外，保护区里的消息在下一轮视图里仍然可见
  const r = run(b, out.state, 60000, tailCfg);
  const visible = r.view.filter((v) => v.tag).map((v) => v.tag.match(/>(m\d+)</)[1]);
  assert.equal(visible[visible.length - 1], "m00061", "最后一条用户消息还在");
});

test("应用：范围从工具结果开始会被扩到原子边界，把它的调用一起折进去", () => {
  const b = body(30, 1200);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  run(b, state, 100000);
  const out = applyCompression({ state, messages: cores, ranges: [{ startId: "m00002", endId: "m00061", summary: "S".repeat(300) }], config: CONFIG, metaToolNames: new Set(), now: 1 });
  assert.equal(out.outcome, "applied", out.result);
  assert.equal(out.blocks[0].startRef, "m00001", "起点的工具调用一并折入");
});

test("应用：块边界蒸馏——T1 块 → T2，T2 块 → T3，T3 再压仍是 T3", () => {
  const b = body(90, 900);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  run(b, state, 300000);
  const meta = new Set();
  // 同批连续分区覆盖完整前沿 m00001–m00181
  const t1 = applyCompression({
    state,
    messages: cores,
    ranges: [
      { startId: "m00001", endId: "m00060", topic: "A", summary: "A".repeat(300) },
      { startId: "m00061", endId: "m00120", topic: "B", summary: "B".repeat(300) },
      { startId: "m00121", endId: "m00181", topic: "C", summary: "C".repeat(300) },
    ],
    config: CONFIG,
    metaToolNames: meta,
    now: 1,
  });
  assert.equal(t1.blocksCreated, 3, t1.result);
  assert.deepEqual(
    t1.blocks.map((x) => x.tier),
    [1, 1, 1],
  );
  // b1–b3 → 一个 T2 块，三个 T1 块并入
  const t2 = applyCompression({ state: t1.state, messages: cores, ranges: [{ startId: "b1", endId: "b3", summary: "D".repeat(500) }], config: CONFIG, metaToolNames: meta, now: 2 });
  assert.equal(t2.outcome, "applied", t2.result);
  assert.equal(t2.blocks[0].tier, 2);
  assert.equal(t2.blocks[0].blockId, "b4");
  assert.deepEqual(
    t2.blocks[0].directBlockIds.slice().sort(),
    ["b1", "b2", "b3"],
  );
  assert.equal(t2.state.blocks.filter((x) => x.active && x.tier === 1).length, 0, "三个 T1 块都已并入");
  const t3 = applyCompression({ state: t2.state, messages: cores, ranges: [{ startId: "b4", endId: "b4", summary: "E".repeat(400) }], config: CONFIG, metaToolNames: meta, now: 3 });
  assert.equal(t3.outcome, "applied", t3.result);
  assert.equal(t3.blocks[0].tier, 3);
  const t3b = applyCompression({ state: t3.state, messages: cores, ranges: [{ startId: "b5", endId: "b5", summary: "F".repeat(400) }], config: CONFIG, metaToolNames: meta, now: 4 });
  assert.equal(t3b.blocks[0].tier, 3, "最高 T3");
});

test("应用：appendOnly=false 时纯消息范围里已有的 T1 块被并入新块", () => {
  const b = body(60, 900);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  const legacy = resolveAcpConfig({ appendOnly: false });
  run(b, state, 200000, legacy);
  const meta = new Set();
  const first = applyCompression({ state, messages: cores, ranges: [{ startId: "m00001", endId: "m00020", summary: "A".repeat(300) }], config: legacy, metaToolNames: meta, now: 1 });
  const second = applyCompression({ state: first.state, messages: cores, ranges: [{ startId: "m00001", endId: "m00040", summary: "B".repeat(400) }], config: legacy, metaToolNames: meta, now: 2 });
  assert.equal(second.outcome, "applied", second.result);
  assert.equal(second.blocks[0].tier, 1);
  assert.deepEqual(
    second.blocks[0].directBlockIds.slice().sort(),
    ["b1"],
  );
  assert.equal(second.state.blocks[0].active, false, "旧的 T1 块已并入");
});

test("应用：各种拒绝——未知 ref、摘要过短、边界混用、整段在保护区内", () => {
  const b = body(30, 1200);
  const { cores } = anthropicToCore(b);
  const state = initialAcpState();
  const tailCfg = resolveAcpConfig({ preserveRecentMessages: 3, preserveRecentTokens: 5000 });
  run(b, state, 100000, tailCfg);
  const apply = (ranges) => applyCompression({ state, messages: cores, ranges, config: tailCfg, metaToolNames: new Set(), now: 1 }).result;
  assert.match(apply([{ startId: "m00001", endId: "m99999", summary: "S".repeat(200) }]), /Unknown or no-longer-present ref/);
  assert.match(apply([{ startId: "m00001", endId: "m00010", summary: "short" }]), /Summary too short/);
  assert.match(apply([{ startId: "m00001", endId: "b1", summary: "S".repeat(200) }]), /Mixed boundaries/);
  assert.match(apply([{ startId: "m00058", endId: "m00061", summary: "S".repeat(200) }]), /Nothing foldable|protected/);
});

test("确定性：同一份输入两次处理得到逐字节相同的视图", () => {
  const mk = () => {
    const s = initialAcpState();
    const b = body(50, 700);
    run(b, s, 100000);
    return { b, s };
  };
  const a = mk();
  const c = mk();
  assert.equal(JSON.stringify(run(a.b, a.s, 100000).view), JSON.stringify(run(c.b, c.s, 100000).view));
});

test("解析：行形态（多段、带主题）、markdown 标题当主题、JSON 形态、错误", () => {
  const r = parseCompressArgs({ content: "m00150–m00220 认证重构\n<summary>第一段</summary>\nb3–b7\n<summary>第二段</summary>\n" });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.ranges.map((x) => [x.startId, x.endId, x.topic, x.summary]),
    [
      ["m00150", "m00220", "认证重构", "<summary>第一段</summary>"],
      ["b3", "b7", "", "<summary>第二段</summary>"],
    ],
  );
  const h = parseCompressArgs({ content: "m00010–m00020\n# 部署记录\n- 做了什么\n- 结果" });
  assert.deepEqual(
    h.ranges.map((x) => [x.topic, x.summary]),
    [["部署记录", "- 做了什么\n- 结果"]],
  );
  const j = parseCompressArgs({ content: '[{"startId":"m00001","endId":"m00002","summary":"x"}]' });
  assert.equal(j.ok, true);
  assert.equal(j.ranges[0].startId, "m00001");
  assert.equal(parseCompressArgs({ content: "只有摘要，没有范围头" }).ok, false);
  assert.equal(parseCompressArgs({ content: 123 }).ok, false);
});

test("工具定义：认出带前缀的工具名，系统提示词里写的是真实名字", () => {
  const found = findAcpTools([{ name: "Bash" }, { name: "mcp__plugin_switchman_switchman-zcode__compress" }, { name: "mcp__plugin_switchman_switchman-zcode__acp_status" }]);
  assert.equal(found.compress, "mcp__plugin_switchman_switchman-zcode__compress");
  assert.equal(found.decompress, null);
  const text = buildCompressSystemPrompt(found);
  assert.ok(text.includes("mcp__plugin_switchman_switchman-zcode__compress"));
  assert.ok(/WHEN NOT TO COMPRESS/.test(text));
});

test("Anthropic 适配：视图未改动时写回的请求体与原请求体一致", () => {
  const b = body(5, 100);
  b.messages[1].content.push({ type: "text", text: "alongside" });
  // 去掉结尾那条与工具结果相邻的用户消息，保持严格的角色交替（上游的形态）
  b.messages.pop();
  const { cores, slots } = anthropicToCore(b);
  const flat = resolveAcpConfig({ injectRefs: false, preserveRecentMessages: 0, preserveRecentTokens: 0 });
  const r = processTurn({ messages: cores, state: initialAcpState(), config: flat, limit: LIMIT, tokenCount: 5000, compressToolName: COMPRESS_TOOL, injectNudge: false });
  const out = applyView(b, cores, slots, r.view, {});
  assert.deepEqual(out.messages, b.messages);
  assert.deepEqual(out.system, b.system);
});

test("Anthropic 适配：折叠后追加新对话的请求体结构合法，摘要、系统提示、nudge 都在", () => {
  const b1 = body(20, 1200);
  b1.messages.pop();
  const { cores: cores1 } = anthropicToCore(b1);
  let state = initialAcpState();
  const meta = new Set([COMPRESS_TOOL]);
  processTurn({ messages: cores1, state, config: CONFIG, limit: LIMIT, tokenCount: 100000, tokenCountSource: "usage", compressToolName: COMPRESS_TOOL, injectNudge: false });
  // 全前沿折叠前 20 轮（m00001–m00040），再追加新轮次进入下一次请求
  const a = applyCompression({ state, messages: cores1, ranges: [{ startId: "m00001", endId: "m00040", summary: "S".repeat(300) }], config: CONFIG, metaToolNames: meta, now: 1 });
  assert.equal(a.outcome, "applied", a.result);
  state = a.state;
  const b = body(40, 1200);
  b.messages.pop();
  const { cores, slots } = anthropicToCore(b);
  const r = processTurn({ messages: cores, state, config: CONFIG, limit: LIMIT, tokenCount: LIMIT * 0.8, tokenCountSource: "usage", compressToolName: COMPRESS_TOOL });
  assert.equal(r.decision.shouldInject, true);
  const out = applyView(b, cores, slots, r.view, { systemText: "SYS", nudgeText: "NUDGE" });
  assert.ok(validStructure(out.messages), "折叠后的消息结构必须合法");
  const last = out.messages[out.messages.length - 1];
  assert.equal(last.role, "user");
  const lastBlocks = blocksOf(last);
  assert.equal(lastBlocks[lastBlocks.length - 1].text, "NUDGE");
  assert.equal(out.system[out.system.length - 1].text, "SYS");
  assert.equal(out.system[0].text, "sys");
  assert.ok(out.messages.some((m) => blocksOf(m).some((c) => c.type === "text" && c.text.includes(SUMMARY_HEADER))));
  assert.ok(out.messages.length < b.messages.length, "被盖住的消息不再发送");
  // 标签加在可见的正文与工具结果上
  const tagged = (c) => (c.type === "text" ? c.text : c.type === "tool_result" && typeof c.content === "string" ? c.content : "");
  assert.ok(out.messages.some((m) => blocksOf(m).some((c) => tagged(c).startsWith('<acp tokens="'))), "可见消息带标签");
});

test("Anthropic 适配：成功的 compress 调用整轮退出视图（调用 + 结果 + 写摘要的思考），没有块的最新一次调用原样保留", () => {
  const b = body(6, 100);
  b.messages.pop(); // 去掉结尾那条用户消息，保持严格的角色交替（上游的形态）
  let state = initialAcpState();
  // 一次 compress 轮：写摘要的思考 + 调用 + 结果，后面接模型的一句话
  const push = (id, content, draft) => {
    b.messages.push({ role: "assistant", content: [{ type: "thinking", thinking: draft, signature: "sig_" + id }, { type: "tool_use", id, name: COMPRESS_TOOL, input: { content } }] });
    b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "[Compressed m00001–m00002 → 1 block(s), ~10 tokens saved.]" }] });
    b.messages.push({ role: "assistant", content: "ok" });
  };
  run(b, state, 1000);
  const draft1 = "D".repeat(400) + " one";
  push("call1", "m00001–m00002\n" + "S".repeat(300), draft1);
  run(b, state, 2000);
  const loose = resolveAcpConfig({ minCompressRange: 0, appendOnly: false, preserveRecentMessages: 1, preserveRecentTokens: 0 });
  // 块靠「创建它的那次调用的 content 哈希」与历史里的调用对应（请求里拿不到工具调用的 ID）
  const content1 = "m00001–m00002\n" + "S".repeat(300);
  const content2 = "m00003–m00004\n" + "T".repeat(300);
  const a1 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00001", endId: "m00002", summary: "S".repeat(300) }], config: loose, metaToolNames: new Set([COMPRESS_TOOL]), callKey: callKeyOfContent({ content: content1 }), now: 1 });
  assert.equal(a1.outcome, "applied", a1.result);
  state = a1.state;
  // 成功的调用：摘要已由块渲染，这一轮整个退出视图——留下的调用、结果和思考只会成为摘要块之间的缝
  const keep = run(b, state, 3000, loose).view;
  assert.equal(keep.some((v) => v.toolCallId === "call1"), false, "已建块的调用不再进视图");
  assert.equal(keep.some((v) => v.text.includes("tokens saved")), false, "它的结果也不再发送");
  assert.equal(keep.some((v) => v.text === draft1), false, "写摘要的思考一并退出");
  // 写回请求体：这一轮不再发送，结构仍然合法
  const { cores, slots } = anthropicToCore(b);
  const out = applyView(b, cores, slots, keep, {});
  const flat = JSON.stringify(out.messages);
  assert.equal(flat.includes("call1") || flat.includes("tokens saved") || flat.includes(draft1), false, "调用、结果、思考都不在请求体里");
  assert.ok(validStructure(out.messages), "写回后的消息结构必须合法");
  // 又一次成功的调用
  const draft2 = "D".repeat(400) + " two";
  push("call2", content2, draft2);
  run(b, state, 4000, loose);
  const a2 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00003", endId: "m00004", summary: "T".repeat(300) }], config: loose, metaToolNames: new Set([COMPRESS_TOOL]), callKey: callKeyOfContent({ content: content2 }), now: 2 });
  assert.equal(a2.outcome, "applied", a2.result);
  state = a2.state;
  const r = run(b, state, 5000, loose).view;
  assert.equal(r.some((v) => v.toolCallId === "call1" || v.toolCallId === "call2"), false);
  assert.equal(r.some((v) => v.text === draft2), false);
  // 还没有块的最新一次调用（失败或待定）：整轮原样保留——含思考，带工具调用的 assistant 轮必须带着自己的思考——模型可以据此重试
  const pending = "m00005–m00006\n" + "P".repeat(300);
  const draft3 = "D".repeat(400) + " three";
  push("call3", pending, draft3);
  const pendingView = run(b, state, 6000, loose).view;
  assert.equal(pendingView.find((v) => v.toolCallId === "call3").input.content, pending);
  assert.equal(pendingView.some((v) => v.text === draft3), true, "待重试那一轮的思考留着");
  // 这次调用被更新的一次取代（两次都没建块）：旧的一轮退出
  push("call4", "m00007–m00008\n" + "Q".repeat(300), "D".repeat(400) + " four");
  const after = run(b, state, 7000, loose).view;
  assert.equal(after.some((v) => v.toolCallId === "call3" || v.text === draft3), false, "被取代的调用连思考一起退出");
  assert.equal(after.some((v) => v.toolCallId === "call4"), true, "最新一次调用留着");
});

test("Anthropic 适配：宿主把被盖住的消息裁掉后，摘要按 ref 序号插回原位（块不会悄悄消失）", () => {
  const b = body(6, 100);
  const loose = resolveAcpConfig({ minCompressRange: 0, appendOnly: false, preserveRecentMessages: 1, preserveRecentTokens: 0 });
  let state = initialAcpState();
  run(b, state, 1000, loose); // 先跑一遍，给消息分配 ref
  // 块盖住第一轮工具往返（m00001–m00002）
  const content = "m00001–m00002\n" + "S".repeat(300);
  const a = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00001", endId: "m00002", summary: "S".repeat(300) }], config: loose, metaToolNames: new Set([COMPRESS_TOOL]), callKey: callKeyOfContent({ content }), now: 1 });
  assert.equal(a.outcome, "applied", a.result);
  const withCall = { ...b, messages: b.messages.concat([
    { role: "assistant", content: [{ type: "tool_use", id: "call1", name: COMPRESS_TOOL, input: { content } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: "[Compressed m00001–m00002 → 1 block(s), ~41 tokens saved.]" }] },
    { role: "assistant", content: "ok" },
  ]) };
  // 正常请求：块画在它盖住的第一条消息处，已建块的 compress 轮退出视图
  const r = run(withCall, a.state, 1000, loose);
  assert.equal(r.view.some((v) => v.synthetic === "summary"), true, "块应画在视图里");
  assert.equal(r.view.some((v) => v.toolCallId === "call1"), false, "已建块的调用不进视图");
  // 宿主把被盖住的那一轮删了：摘要仍在视图里（按 ref 序号插回原位），调用照样退出
  const trimmed = { ...withCall, messages: withCall.messages.filter((m) => !JSON.stringify(m.content).includes('"c0"')) };
  assert.equal(trimmed.messages.length, withCall.messages.length - 2);
  const t = run(trimmed, a.state, 1000, loose);
  const summaries = t.view.filter((v) => v.synthetic === "summary");
  assert.equal(summaries.length, 1, "摘要不应消失");
  assert.equal(summaries[0].blockId, "b1");
  assert.ok(t.view.indexOf(summaries[0]) < t.view.findIndex((v) => v.contentType === "tool-result"), "摘要插在第一条工具结果之前");
  assert.equal(t.view.some((v) => v.toolCallId === "call1"), false, "调用照样退出视图");
});

test("工具执行：compress / decompress / search_context / acp_status 串起来跑一遍", () => {
  const b = body(60, 900);
  const { cores } = anthropicToCore(b);
  const session = openSession({ state: null, messages: cores, config: CONFIG, limit: LIMIT, compressToolName: COMPRESS_TOOL });
  const status0 = runStatus(session, { config: CONFIG });
  assert.match(status0.text, /ACP Status:/);
  assert.match(status0.text, /FRONTIER \(append-only/);
  // compress：同批两段连续覆盖完整前沿 m00001–m00121
  const c = runCompress(session, { content: "m00001–m00060 认证\n" + "A".repeat(400) + "\nm00061–m00121 部署\n" + "B".repeat(400) }, { config: CONFIG, compressToolName: COMPRESS_TOOL, compressCallId: "cc", now: 1 });
  assert.equal(c.ok, true, c.text);
  assert.match(c.text, /2 block\(s\)/);
  const session2 = openSession({ state: c.state, messages: cores, config: CONFIG, limit: LIMIT, compressToolName: COMPRESS_TOOL });
  const beforeRead = JSON.stringify(session2.state);
  // decompress：只读取回 b1 的原文
  const d = runDecompress(session2, { blockId: "b1" }, {});
  assert.equal(d.ok, true);
  assert.match(d.text, /\[m00001 assistant Bash\]/);
  assert.ok(d.text.length > 5000);
  assert.equal(JSON.stringify(session2.state), beforeRead, "只读 decompress 不改状态");
  const d2 = runDecompress(session2, { startId: "m00003", endId: "m00004" }, {});
  assert.match(d2.text, /\[m00003 assistant Bash\]/);
  assert.match(d2.text, /\[m00004 user Bash\]/);
  // search：摘要里有关键词的块能搜到
  const s = runSearch(session2, { query: "AAAAAAAA" });
  assert.match(s.text, /b1/);
  assert.doesNotMatch(s.text, /- b2/, "b2 的摘要不含这个关键词");
  // status：能看到块清单
  const status1 = runStatus(session2, { config: CONFIG });
  assert.match(status1.text, /T1: b1/);
  // 拒绝：摘要过短
  const bad = runCompress(session2, { content: "b1–b2\nshort" }, { config: CONFIG, compressToolName: COMPRESS_TOOL, now: 2 });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /Summary too short/);
  // collectContent 的截断提示
  const big = collectContent(cores, session2.state, { startId: "m00041", endId: "m00120" });
  assert.equal(big.truncated, true);
  assert.match(big.text, /truncated at m\d+/);
});

test("块蒸馏：块之间夹着 compress 元调用和已升层的块时，整段同层块仍可一次蒸馏且不误吞高层块", () => {
  const b = body(20, 400);
  const loose = resolveAcpConfig({ minCompressRange: 0, appendOnly: false, preserveRecentMessages: 1, preserveRecentTokens: 0 });
  const meta = new Set([COMPRESS_TOOL]);
  const pushCompress = (id, content) => {
    b.messages.push({ role: "assistant", content: [{ type: "tool_use", id, name: COMPRESS_TOOL, input: { content } }] });
    b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "[Compressed → 1 block(s)]" }] });
  };
  let state = initialAcpState();
  run(b, state, 1000, loose);
  // 连续建 3 个 T1 块，并在它们之后插入真实的 compress 元调用与新一轮消息
  const c1 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00001", endId: "m00006", summary: "A".repeat(300) }], config: loose, metaToolNames: meta, now: 1 });
  assert.equal(c1.outcome, "applied", c1.result);
  state = c1.state;
  pushCompress("meta1", "m00001–m00006\n" + "A".repeat(300));
  b.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "x1", name: "Bash", input: { command: "echo x1" } }] });
  b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "x1", content: "X".repeat(400) }] });
  run(b, state, 2000, loose);

  const c2 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00007", endId: "m00014", summary: "B".repeat(300) }], config: loose, metaToolNames: meta, now: 2 });
  assert.equal(c2.outcome, "applied", c2.result);
  state = c2.state;
  pushCompress("meta2", "m00007–m00014\n" + "B".repeat(300));
  b.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "x2", name: "Bash", input: { command: "echo x2" } }] });
  b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "x2", content: "Y".repeat(400) }] });
  run(b, state, 3000, loose);

  const c3 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00015", endId: "m00024", summary: "C".repeat(300) }], config: loose, metaToolNames: meta, now: 3 });
  assert.equal(c3.outcome, "applied", c3.result);
  state = c3.state;

  // 把 b1–b2 蒸馏成 T2 块 b4（中间隔着 meta1 元调用）
  const d1 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "b1", endId: "b2", summary: "T2_FIRST".repeat(40) }], config: loose, metaToolNames: meta, now: 4 });
  assert.equal(d1.outcome, "applied", d1.result);
  state = d1.state;
  const b4 = state.blocks.find((x) => x.blockId === "b4");
  assert.equal(b4.tier, 2);
  assert.equal(state.blocks.find((x) => x.blockId === "b1").active, false, "b1 应被 b4 吸收");
  assert.equal(state.blocks.find((x) => x.blockId === "b2").active, false, "b2 应被 b4 吸收");

  // 再建一个 T1 块 b5，使其块编号（b3、b5）夹着已升层的 T2 块 b4，且中间仍有 meta2 元调用
  const c5 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "m00025", endId: "m00034", summary: "D".repeat(300) }], config: loose, metaToolNames: meta, now: 5 });
  assert.equal(c5.outcome, "applied", c5.result);
  state = c5.state;

  const d2 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "b3", endId: "b5", summary: "T2_SECOND".repeat(40) }], config: loose, metaToolNames: meta, now: 6 });
  assert.equal(d2.outcome, "applied", d2.result);
  state = d2.state;
  const b6 = state.blocks.find((x) => x.blockId === "b6");
  assert.equal(b6.tier, 2, "应生成第二个 T2 块 b6");
  assert.equal(state.blocks.find((x) => x.blockId === "b3").active, false, "b3 应被 b6 吸收");
  assert.equal(state.blocks.find((x) => x.blockId === "b5").active, false, "b5 应被 b6 吸收");
  assert.equal(state.blocks.find((x) => x.blockId === "b4").active, true, "夹在编号区间里的 T2 块 b4 不应被降级或误吞");

  // 最后把两个 T2 块（b4–b6）进一步蒸馏成 T3 块 b7
  const d3 = applyCompression({ state, messages: anthropicToCore(b).cores, ranges: [{ startId: "b4", endId: "b6", summary: "T3_TOP".repeat(40) }], config: loose, metaToolNames: meta, now: 7 });
  assert.equal(d3.outcome, "applied", d3.result);
  state = d3.state;
  const b7 = state.blocks.find((x) => x.blockId === "b7");
  assert.equal(b7.tier, 3, "b4–b6 应蒸馏为 T3 块");
  assert.equal(state.blocks.find((x) => x.blockId === "b4").active, false);
  assert.equal(state.blocks.find((x) => x.blockId === "b6").active, false);
});

