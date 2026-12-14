// 严格前沿追加折叠、强制总结挂起锁、两段升级 tool_choice 熔断、以及摘要模式 CCR 旁路回归测试。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  resolveAcpConfig,
  initialAcpState,
  processTurn,
  applyCompression,
  computeAtomIds,
  computeFrontierRange,
  buildCompressibleRanges,
  hasSummaryTools,
} from "../switchman.acp.index.js";
import { computeProtection } from "../switchman.acp.protect.js";
import { decideNudge, stampNudgeShown, renderNudgeText } from "../switchman.acp.nudge.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { runSummaryRequest, recordUsage } from "../switchman.gateway.js";
import { resolveOptions } from "../switchman.options.js";
import { loadSession, saveSession, resetSessionCaches } from "../switchman.session.js";
import { onRequest } from "../switchman.middleware.js";
import { render, toolText } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIMIT = 500000;
const PREFIX = "mcp__plugin_switchman_switchman-zcode__";
const COMPRESS = PREFIX + "compress";
const META = new Set([COMPRESS]);
const TOOL_NAMES = ["compress", "decompress", "search_context", "acp_status"].map((n) => PREFIX + n);

function summaryToolsFor(protocol) {
  if (protocol === "anthropic") return TOOL_NAMES.map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } }));
  if (protocol === "chat") return TOOL_NAMES.map((name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } }));
  if (protocol === "responses") return TOOL_NAMES.map((name) => ({ type: "function", name, parameters: { type: "object", properties: {} } }));
  return [{ functionDeclarations: TOOL_NAMES.map((name) => ({ name, parameters: { type: "OBJECT", properties: {} } })) }];
}

function attachSummaryTools(body, protocol) {
  const b = structuredClone(body);
  const extra = summaryToolsFor(protocol);
  b.tools = Array.isArray(b.tools) ? [...b.tools, ...extra] : extra;
  return b;
}
const SUMMARY =
  "- 目标与背景：修复前缀缓存失效与未强制折叠问题\n- 关键产物：switchman.acp.apply.js、switchman.acp.nudge.js、switchman.gateway.js\n- 结论：全前沿追加折叠并保持前缀逐字节不可变，避免缓存雪崩。";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switchman-append-only-"));
}

function optsOf(dir, extra = {}) {
  return resolveOptions({
    mode: "on",
    summaries: true,
    sessionsDir: path.join(dir, "sessions"),
    kernelDir: path.join(dir, "kernel"),
    archiveDir: path.join(dir, "arch"),
    ...extra,
  });
}

function sendReq(body, ctx, o, now) {
  return runSummaryRequest({ body, ctx, o, protocol: "anthropic", pluginDir: PLUGIN_DIR, now });
}

function feedUsage(ctx, o, inputTokens, outputTokens = 500) {
  return recordUsage({
    body: { usage: { input_tokens: inputTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: outputTokens } },
    ctx,
    o,
    protocol: "anthropic",
  });
}

/** 构造带首条多块 system-reminder（模拟 ZCode 会话头）与 N 轮工具往返的 Anthropic 请求体 */
function zcodeBody(turns, { size = 1200, midUserAt = -1, thinking = null } = {}) {
  const messages = [
    {
      role: "user",
      content: [
        { type: "text", text: "<system-reminder>session env</system-reminder>" },
        { type: "text", text: "请帮我修复这个缓存与折叠 bug。" },
      ],
    },
  ];
  for (let i = 0; i < turns; i++) {
    if (i === midUserAt) {
      messages.push({ role: "user", content: "中途插话：请继续推进并顺手检查日志。" });
    }
    const id = "toolu_" + String(i + 1).padStart(4, "0");
    messages.push({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/src/f${i}.js` } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: toolText(size, "t" + i) }] });
  }
  const body = {
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    system: [{ type: "text", text: "You are a helpful coding assistant." }],
    tools: summaryToolsFor("anthropic"),
    messages,
  };
  if (thinking) body.thinking = thinking;
  return body;
}

function contextOf(messages, state, config) {
  const atomIds = computeAtomIds(messages);
  const protection = computeProtection(messages, state, config, atomIds);
  return { atomIds, protection, metaToolNames: META };
}

function frontierOf(messages, state, config) {
  return computeFrontierRange(messages, state, config, contextOf(messages, state, config));
}

function effectiveOf(messages, state, config) {
  return buildCompressibleRanges(messages, state, config, contextOf(messages, state, config));
}

function advanceTurn(body, state, config, { tokenCount = 80000, source = "usage", injectNudge = true } = {}) {
  const { cores, slots } = toCore("anthropic", body);
  const res = processTurn({
    messages: cores,
    state,
    config,
    limit: LIMIT,
    tokenCount,
    tokenCountSource: source,
    compressToolName: COMPRESS,
    injectNudge,
  });
  return { cores, slots, res };
}

test("严格前沿追加：拒绝留尾、跳空、吞并已有固定块与同批乱序/重叠，仅放行完整前沿", () => {
  const config = resolveAcpConfig({});
  const state = initialAcpState();
  const body1 = zcodeBody(30, { size: 1200 });
  const { cores: cores1 } = advanceTurn(body1, state, config, { injectNudge: false });

  const frontier1 = frontierOf(cores1, state, config);
  assert.ok(frontier1, "首阶段应有完整前沿");
  // 首条多块 user 消息（cores[0]=BLOCKED + cores[1]=m00001 同属 atom 0）整块固定，前沿从第一轮工具调用 m00002 开始
  assert.equal(frontier1.startRef, "m00002");
  // 默认保留最近 3 步（第 28~30 轮，m00056–m00061）：前沿止于第 27 轮的结果
  assert.equal(frontier1.endRef, "m00055");

  // 1) 留尾被拒
  const partialTail = applyCompression({
    state,
    messages: cores1,
    ranges: [{ startId: "m00002", endId: "m00030", summary: SUMMARY }],
    config,
    metaToolNames: META,
    callKey: "c_tail",
    now: 1,
  });
  assert.equal(partialTail.outcome, "refused");
  assert.match(partialTail.result, /ENTIRE frontier range m00002–m00055/);
  assert.equal(state.blocks.length, 0);

  // 2) 跳空被拒
  const skipHead = applyCompression({
    state,
    messages: cores1,
    ranges: [{ startId: "m00020", endId: "m00055", summary: SUMMARY }],
    config,
    metaToolNames: META,
    callKey: "c_skip",
    now: 2,
  });
  assert.equal(skipHead.outcome, "refused");
  assert.match(skipHead.result, /ENTIRE frontier range m00002–m00055/);

  // 3) 同批乱序被拒
  const outOfOrder = applyCompression({
    state,
    messages: cores1,
    ranges: [
      { startId: "m00032", endId: "m00055", summary: SUMMARY },
      { startId: "m00002", endId: "m00031", summary: SUMMARY },
    ],
    config,
    metaToolNames: META,
    callKey: "c_order",
    now: 3,
  });
  assert.equal(outOfOrder.outcome, "refused");
  assert.match(outOfOrder.result, /out of order or overlaps/);

  // 4) 同批重叠被拒
  const overlap = applyCompression({
    state,
    messages: cores1,
    ranges: [
      { startId: "m00002", endId: "m00040", summary: SUMMARY },
      { startId: "m00035", endId: "m00055", summary: SUMMARY },
    ],
    config,
    metaToolNames: META,
    callKey: "c_overlap",
    now: 4,
  });
  assert.equal(overlap.outcome, "refused");
  assert.match(overlap.result, /out of order or overlaps/);

  // 5) 正确覆盖整个前沿 -> 生成 b1
  const ok1 = applyCompression({
    state,
    messages: cores1,
    ranges: [{ startId: frontier1.startRef, endId: frontier1.endRef, summary: SUMMARY }],
    config,
    metaToolNames: META,
    callKey: "c_ok1",
    now: 5,
  });
  assert.equal(ok1.outcome, "applied", ok1.result);
  assert.equal(ok1.state.blocks.length, 1);

  // 追加第 2 阶段（共 60 轮）
  const body2 = zcodeBody(60, { size: 1200 });
  const { cores: cores2 } = advanceTurn(body2, ok1.state, config, { injectNudge: false });
  const frontier2 = frontierOf(cores2, ok1.state, config);
  // b1 之后紧接第 28 轮（m00056）；最近 3 步（第 58~60 轮）留尾
  assert.equal(frontier2.startRef, "m00056");
  assert.equal(frontier2.endRef, "m00115");

  // 6) 试图前插/吞并已有固定块 b1（从 m00002 起）被拒
  const touchFixed = applyCompression({
    state: ok1.state,
    messages: cores2,
    ranges: [{ startId: "m00002", endId: "m00115", summary: SUMMARY }],
    config,
    metaToolNames: META,
    callKey: "c_touch",
    now: 6,
  });
  assert.equal(touchFixed.outcome, "refused");
  assert.match(touchFixed.result, /overlaps or precedes existing fixed block/);

  // 7) 第 2 阶段同批无间隙连续两段覆盖满前沿 -> 允许并依次追加 b2、b3
  const ok2 = applyCompression({
    state: ok1.state,
    messages: cores2,
    ranges: [
      { startId: "m00056", endId: "m00085", summary: SUMMARY + "（前段）" },
      { startId: "m00086", endId: "m00115", summary: SUMMARY + "（后段）" },
    ],
    config,
    metaToolNames: META,
    callKey: "c_ok2",
    now: 7,
  });
  assert.equal(ok2.outcome, "applied", ok2.result);
  assert.equal(ok2.state.blocks.filter((b) => b.active).length, 3);
});

test("连续追加 b1 → 新对话 → b2：system + 固定前缀 + 已有块逐字节完全不变（保前缀缓存命中）", () => {
  const config = resolveAcpConfig({});
  const state = initialAcpState();

  // 第 1 阶段 25 轮 → 满前沿压出 b1
  const body1 = zcodeBody(25, { size: 1200 });
  const t1 = advanceTurn(body1, state, config, { injectNudge: false });
  const f1 = frontierOf(t1.cores, state, config);
  const a1 = applyCompression({
    state,
    messages: t1.cores,
    ranges: [{ startId: f1.startRef, endId: f1.endRef, summary: SUMMARY + " #b1" }],
    config,
    metaToolNames: META,
    callKey: "c_b1",
    now: 1,
  });
  assert.equal(a1.outcome, "applied", a1.result);

  // 追加到 50 轮，渲染出视图 outAfterB1
  const body2 = zcodeBody(50, { size: 1200 });
  const t2 = advanceTurn(body2, a1.state, config, { injectNudge: false });
  const outAfterB1 = applyViewOf("anthropic", body2, t2.cores, t2.slots, t2.res.view, { systemPrompt: "RULES" });
  assertStillValid(outAfterB1, "anthropic", body2);

  // 记下 b1 及其之前的整段前缀（Pinned 首条 user + b1 摘要本身）
  const idxB1InOut1 = outAfterB1.messages.findIndex((m) => JSON.stringify(m).includes("#b1"));
  assert.ok(idxB1InOut1 >= 0, "视图里应含 b1");
  const prefixThroughB1 = JSON.stringify(outAfterB1.messages.slice(0, idxB1InOut1 + 1));
  const systemSnap = JSON.stringify(outAfterB1.system);

  // 第 2 阶段满前沿压出 b2
  const f2 = frontierOf(t2.cores, a1.state, config);
  const a2 = applyCompression({
    state: a1.state,
    messages: t2.cores,
    ranges: [{ startId: f2.startRef, endId: f2.endRef, summary: SUMMARY + " #b2" }],
    config,
    metaToolNames: META,
    callKey: "c_b2",
    now: 2,
  });
  assert.equal(a2.outcome, "applied", a2.result);

  // 再追加到 58 轮，渲染出视图 outAfterB2
  const body3 = zcodeBody(58, { size: 1200 });
  const t3 = advanceTurn(body3, a2.state, config, { injectNudge: false });
  const outAfterB2 = applyViewOf("anthropic", body3, t3.cores, t3.slots, t3.res.view, { systemPrompt: "RULES" });
  assertStillValid(outAfterB2, "anthropic", body3);

  // 1) system 逐字节相同
  assert.equal(JSON.stringify(outAfterB2.system), systemSnap, "system 必须逐字节不变");
  // 2) b1 及之前的前缀逐字节相同（当 b1 与 b2 合并进同一条首部 user 消息时，b1 对应的内容块及之前块必须逐字节不变）
  const b1Msg = outAfterB1.messages[idxB1InOut1];
  const b2Msg = outAfterB2.messages[idxB1InOut1];
  if (JSON.stringify(outAfterB2.messages.slice(0, idxB1InOut1 + 1)) !== prefixThroughB1) {
    // 若相邻 user 被合并进同一条 user.content 数组，则前缀所有消息及 b1 前面的所有 content block 必须逐字节完全一致，b2 只能追加在其后面
    assert.equal(
      JSON.stringify(outAfterB2.messages.slice(0, idxB1InOut1)),
      JSON.stringify(outAfterB1.messages.slice(0, idxB1InOut1)),
      "b1 之前的消息必须逐字节不变",
    );
    assert.ok(Array.isArray(b1Msg.content) && Array.isArray(b2Msg.content));
    assert.equal(
      JSON.stringify(b2Msg.content.slice(0, b1Msg.content.length)),
      JSON.stringify(b1Msg.content),
      "b1 内容块本身必须逐字节不变，b2 严格追加在其之后",
    );
    assert.ok(JSON.stringify(b2Msg.content[b1Msg.content.length]).includes("#b2"), "b2 必须紧接在 b1 之后无任何夹杂原文");
  } else {
    assert.ok(JSON.stringify(outAfterB2.messages[idxB1InOut1 + 1]).includes("#b2"), "b2 必须紧贴在 b1 之后");
  }

  // 3) 继续追加到 62 轮，整个 pinned + b1 + b2 前缀逐字节不变
  const body4 = zcodeBody(62, { size: 1200 });
  const t4 = advanceTurn(body4, a2.state, config, { injectNudge: false });
  const outAfterB2More = applyViewOf("anthropic", body4, t4.cores, t4.slots, t4.res.view, { systemPrompt: "RULES" });
  const idxB2InOut3 = outAfterB2.messages.findIndex((m) => JSON.stringify(m).includes("#b2"));
  assert.equal(
    JSON.stringify(outAfterB2More.messages.slice(0, idxB2InOut3 + 1)),
    JSON.stringify(outAfterB2.messages.slice(0, idxB2InOut3 + 1)),
    "b2 落定后追加新对话，system + pinned + b1 + b2 前缀必须逐字节不变",
  );
});

test("移除 Rule 3 后，历史中段用户消息不再切碎前沿（复现 sess_613f9a11 中段卡死问题）", () => {
  const config = resolveAcpConfig({});
  const state = initialAcpState();
  // 在第 15 轮处插入一条中段用户消息，后面再跟 40 轮工具调用
  const body = zcodeBody(55, { size: 1200, midUserAt: 15 });
  const { cores } = advanceTurn(body, state, config, { injectNudge: false });

  const { compressible: ranges } = effectiveOf(cores, state, config);
  assert.equal(ranges.length, 1, "只能有唯一的连续前沿范围，不可被中段用户消息切两段");
  const frontier = ranges[0];
  assert.equal(frontier.startRef, "m00002");
  // 中段用户消息之后的编号 +1；默认留 3 步（第 53~55 轮），前沿止于第 52 轮的结果
  assert.equal(frontier.endRef, "m00106");

  const a = applyCompression({
    state,
    messages: cores,
    ranges: [{ startId: frontier.startRef, endId: frontier.endRef, summary: SUMMARY }],
    config,
    metaToolNames: META,
    callKey: "c_mid",
    now: 1,
  });
  assert.equal(a.outcome, "applied", a.result);
  // 折完之后当前已无任何未折前沿
  assert.equal(frontierOf(cores, a.state, config), null);
});

test("强制挂起锁 + forceToolChoice 两段升级（escalate / always / off）+ 四协议格式 + Anthropic thinking 避坑", () => {
  const body = zcodeBody(60, { size: 4200 });
  const { cores } = toCore("anthropic", body);

  // 1) 默认 escalate：第 1 次不锁 tool_choice，无视后第 2 次立刻 overdue 追打并锁 tool_choice
  const cfgEsc = resolveAcpConfig({});
  const stEsc = initialAcpState();
  advanceTurn(body, stEsc, cfgEsc, { tokenCount: 10000, injectNudge: false }); // 首轮钉锚点
  const d1 = decideNudge({
    config: cfgEsc,
    state: stEsc,
    limit: LIMIT,
    tokenCount: 80000,
    tokenCountSource: "usage",
    effectiveRanges: effectiveOf(cores, stEsc, cfgEsc).effective,
  });
  assert.equal(d1.shouldInject, true);
  assert.equal(d1.mandatory, true);
  assert.equal(d1.overdue, false);
  assert.equal(d1.attempts, 1);
  assert.equal(d1.forceToolChoice, false, "escalate 首轮不设 tool_choice 以保本轮前缀缓存");
  stampNudgeShown(stEsc, 80000, d1.tier);
  assert.equal(stEsc.nudge.pendingTier, 1);
  assert.equal(stEsc.nudge.pendingAttempts, 1);

  const fEsc = frontierOf(cores, stEsc, cfgEsc);
  d1.frontier = fEsc;
  d1.compressibleRanges = [fEsc];
  const txt1 = renderNudgeText(d1, { toolName: COMPRESS }).text;
  assert.match(txt1, /\[MANDATORY COMPRESSION REQUIRED\]/);
  assert.match(txt1, /m00002–m00115/, "前沿止于最近 3 步之前");

  // 下一轮增长为 0（模型无视了），挂起锁立刻追打并升级 tool_choice
  const d2 = decideNudge({
    config: cfgEsc,
    state: stEsc,
    limit: LIMIT,
    tokenCount: 80000,
    tokenCountSource: "usage",
    effectiveRanges: effectiveOf(cores, stEsc, cfgEsc).effective,
  });
  assert.equal(d2.shouldInject, true);
  assert.equal(d2.overdue, true);
  assert.equal(d2.attempts, 2);
  assert.equal(d2.forceToolChoice, true, "escalate 次轮起升级物理 tool_choice");
  d2.frontier = fEsc;
  d2.compressibleRanges = [fEsc];
  const txt2 = renderNudgeText(d2, { toolName: COMPRESS }).text;
  assert.match(txt2, /\[MANDATORY COMPRESSION OVERDUE — ATTEMPT #2\]/);

  // 2) always：第 1 轮即强锁；off：追打也不强锁
  const cfgAlways = resolveAcpConfig({ forceToolChoice: "always" });
  const stAlways = initialAcpState();
  advanceTurn(body, stAlways, cfgAlways, { tokenCount: 10000, injectNudge: false });
  const da = decideNudge({
    config: cfgAlways,
    state: stAlways,
    limit: LIMIT,
    tokenCount: 80000,
    tokenCountSource: "usage",
    effectiveRanges: effectiveOf(cores, stAlways, cfgAlways).effective,
  });
  assert.equal(da.forceToolChoice, true);

  const cfgOff = resolveAcpConfig({ forceToolChoice: "off" });
  const stOff = initialAcpState();
  advanceTurn(body, stOff, cfgOff, { tokenCount: 10000, injectNudge: false });
  stOff.nudge.pendingTier = 1;
  stOff.nudge.pendingAttempts = 3;
  const doff = decideNudge({
    config: cfgOff,
    state: stOff,
    limit: LIMIT,
    tokenCount: 80000,
    tokenCountSource: "usage",
    effectiveRanges: effectiveOf(cores, stOff, cfgOff).effective,
  });
  assert.equal(doff.overdue, true);
  assert.equal(doff.forceToolChoice, false);

  // 3) 四协议 applyViewOf 写入正确的 forceToolName，且 Anthropic 开 thinking 时自动跳过防 400
  const script = [{ user: "hi" }, { tool: "Bash", input: { command: "ls" }, result: toolText(300, "x") }];
  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    const b = render(script, protocol);
    const { cores: cs, slots } = toCore(protocol, b);
    const st = initialAcpState();
    const { view } = processTurn({ messages: cs, state: st, config: cfgEsc, limit: LIMIT, tokenCount: 1000, tokenCountSource: "estimate", compressToolName: COMPRESS, injectNudge: false });
    const out = applyViewOf(protocol, b, cs, slots, view, { nudgeText: "MANDATORY", forceToolName: COMPRESS });
    if (protocol === "anthropic") assert.deepEqual(out.tool_choice, { type: "tool", name: COMPRESS });
    if (protocol === "chat") assert.deepEqual(out.tool_choice, { type: "function", function: { name: COMPRESS } });
    if (protocol === "responses") assert.deepEqual(out.tool_choice, { type: "function", name: COMPRESS });
    if (protocol === "gemini") assert.deepEqual(out.toolConfig?.functionCallingConfig, { mode: "ANY", allowedFunctionNames: [COMPRESS] });
  }

  // Anthropic 开启 thinking（enabled / adaptive）时跳过 tool_choice
  for (const thinking of [{ type: "enabled", budget_tokens: 2048 }, { type: "adaptive" }]) {
    const bThink = zcodeBody(2, { size: 300, thinking });
    const { cores: cs, slots } = toCore("anthropic", bThink);
    const st = initialAcpState();
    const { view } = processTurn({ messages: cs, state: st, config: cfgEsc, limit: LIMIT, tokenCount: 1000, tokenCountSource: "estimate", compressToolName: COMPRESS, injectNudge: false });
    const out = applyViewOf("anthropic", bThink, cs, slots, view, { nudgeText: "MANDATORY", forceToolName: COMPRESS });
    assert.equal(out.tool_choice, undefined, `thinking=${thinking.type} 时绝不能写强制 tool_choice`);
  }
});

test("端到端网关：挂起追打 → 同 ids 重试触发 tool_choice 400 自动熔断 → 全前沿压缩后清锁", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir);
    const ctx = { protocol: "anthropic", agent: "zcode", model: "claude-sonnet-4-6", session: "s_fuse" };

    // 第 1 步：建会话并在第 2 轮用实报 15K 钉下参考水位，随后模型产出成长到实报 85K
    const b1 = zcodeBody(10, { size: 4200 });
    assert.ok(sendReq(b1, ctx, o, 1000));
    feedUsage(ctx, o, 15000, 500);
    assert.ok(sendReq(zcodeBody(54, { size: 4200 }), ctx, o, 1500));
    feedUsage(ctx, o, 85000, 500);

    // 第 2 步：下一次请求读到实报 85K（增长 70K >= 22.5K，T1 有效量 >= 50K）→ 首次触发强制 nudge，不设 tool_choice
    const b2 = zcodeBody(55, { size: 4200 });
    const r2 = sendReq(b2, ctx, o, 2000);
    assert.equal(r2.info.nudge, 1);
    assert.equal(r2.info.nudgeAttempts, 1);
    assert.equal(r2.info.forcedToolChoice, false);
    assert.equal(r2.body.tool_choice, undefined);
    feedUsage(ctx, o, 86000, 500);

    // 第 3 步：模型无视，继续发请求（仅加 1 轮，增长远低于 22.5K）→ 立刻强制追打且强锁 tool_choice
    const b3 = zcodeBody(56, { size: 4200 });
    const r3 = sendReq(b3, ctx, o, 3000);
    assert.equal(r3.info.nudge, 1);
    assert.match(r3.info.nudgeReason, /mandatory-overdue/);
    assert.equal(r3.info.nudgeAttempts, 2);
    assert.equal(r3.info.forcedToolChoice, true);
    assert.deepEqual(r3.body.tool_choice, { type: "tool", name: COMPRESS });

    // 模拟上游对强制 tool_choice 返回 400（无 recordUsage），客户端用相同消息重试 b3 → 自动熔断 toolChoiceUnsupported
    const r3Retry = sendReq(b3, ctx, o, 4000);
    assert.equal(r3Retry.info.nudge, 1, "熔断后仍继续发送强制文本追打");
    assert.equal(r3Retry.info.forcedToolChoice, false, "熔断后不再设 tool_choice");
    assert.equal(r3Retry.body.tool_choice, undefined);
    const loaded = loadSession(o.sessionsDir, "s_fuse");
    assert.equal(loaded.state.meta.toolChoiceUnsupported, true, "已记录 toolChoiceUnsupported 持久熔断标记");

    // 模拟 MCP 侧执行全前沿 compress 写回 state.json
    const frontier = frontierOf(loaded.messages, loaded.state, o.acp);
    const applied = applyCompression({
      state: loaded.state,
      messages: loaded.messages,
      ranges: [{ startId: frontier.startRef, endId: frontier.endRef, summary: SUMMARY }],
      config: o.acp,
      metaToolNames: META,
      callKey: "c_clear",
      now: 5000,
    });
    assert.equal(applied.outcome, "applied", applied.result);
    assert.equal(applied.state.nudge.pendingTier, null, "折叠成功后挂起锁清除");
    assert.equal(applied.state.nudge.pendingAttempts, 0);
    saveSession(o.sessionsDir, "s_fuse", { state: applied.state, cores: loaded.messages, meta: loaded.meta });

    // 第 4 步：再追加 1 轮，网关不再追打，且摘要块已进入视图
    const b4 = zcodeBody(57, { size: 4200 });
    const r4 = sendReq(b4, ctx, o, 6000);
    assert.equal(r4.info.nudge, null, "清锁后下轮恢复正常静默");
    assert.ok(JSON.stringify(r4.body.messages).includes("Compressed conversation section"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("middleware.js 遇到摘要工具请求直接旁路不跑 CCR，消除双重折叠导致的缓存翻转", () => {
  const ctxOf = (options, protocol) => ({ protocol, model: "claude-sonnet-4-6", stream: true, agent: "zcode", options, state: {} });
  // 构造带大工具结果的四协议请求（前段有超大工具输出 + 尾段新鲜区，足以触发 CCR hugeToolTokens 规则）
  const script = [{ user: "start" }];
  for (let i = 0; i < 4; i++) script.push({ tool: "Bash", input: { command: "cat big" + i }, result: toolText(24000, "huge" + i) });
  for (let i = 0; i < 12; i++) script.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(300, "tail" + i) });
  script.push({ user: "continue" });

  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    const plain = render(script, protocol);
    const withTools = attachSummaryTools(plain, protocol);
    assert.equal(hasSummaryTools(withTools, protocol), true, `${protocol} 应识别到摘要工具`);
    const snapshot = JSON.stringify(withTools);
    const res = onRequest(withTools, ctxOf({ mode: "on", log: "never" }, protocol));
    assert.equal(res, undefined, `${protocol} 摘要模式下 middleware 必须旁路返回 undefined`);
    assert.equal(JSON.stringify(withTools), snapshot, `${protocol} 请求体必须逐字节不变`);

    // 移除摘要工具后，middleware 恢复正常 CCR 折叠
    assert.equal(hasSummaryTools(plain, protocol), false);
    const resPlain = onRequest(plain, ctxOf({ mode: "on", log: "never" }, protocol));
    assert.ok(resPlain, `${protocol} 无摘要工具时 middleware 应照常执行 CCR 折叠`);
  }

  // 当显式配置 summaries: false 时，即便带摘要工具也允许 middleware 执行 CCR
  const bodyAnthro = attachSummaryTools(render(script, "anthropic"), "anthropic");
  assert.ok(onRequest(bodyAnthro, ctxOf({ mode: "on", summaries: false, log: "never" }, "anthropic")));
});

test("复现 sess_613f9a11 完整生命周期：多阶段长对话、大工具结果、中段 user 消息，零缓存破坏", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir);
    const ctx = { protocol: "anthropic", agent: "zcode", model: "claude-sonnet-4-6", session: "s_613f9a11_replay" };

    // 阶段 1：首轮建会话 → 钉基线 18K → 成长到实报 95K（含中段用户消息与 25KB 大工具输出）
    assert.ok(sendReq(zcodeBody(10, { size: 4200 }), ctx, o, 1000));
    feedUsage(ctx, o, 18000, 400);
    const bPre1 = zcodeBody(54, { size: 4200, midUserAt: 20 });
    bPre1.messages[10].content[0].content = toolText(25000, "giant_log");
    assert.equal(sendReq(bPre1, ctx, o, 1500).info.folded, 0);
    feedUsage(ctx, o, 95000, 500);

    const bPhase1 = zcodeBody(55, { size: 4200, midUserAt: 20 });
    // 往第 5 轮塞入一个 25KB 超大工具结果（老版本摘要模式里 CCR 会在它出新鲜区后原地翻来覆去折掉破坏缓存）
    bPhase1.messages[10].content[0].content = toolText(25000, "giant_log");
    const r1 = sendReq(bPhase1, ctx, o, 2000);
    assert.equal(r1.info.folded, 0, "摘要模式默认关闭 CCR，绝不原地篡改超大工具结果");
    assert.equal(r1.info.nudge, 1, "触发 T1 强制折叠");
    assert.equal(r1.info.forcedToolChoice, false, "第 1 轮不锁 tool_choice 保缓存");
    feedUsage(ctx, o, 96000, 500);

    // 阶段 2：假设模型想只折前一半（复现 sess_613f9a11 seq=74 只折 m00013–m00099 留尾 50K 的灾难）→ 网关强制拒绝！
    const s1 = loadSession(o.sessionsDir, ctx.session);
    const f1 = frontierOf(s1.messages, s1.state, o.acp);
    const badPartial = applyCompression({
      state: s1.state,
      messages: s1.messages,
      ranges: [{ startId: f1.startRef, endId: "m00040", summary: SUMMARY }],
      config: o.acp,
      metaToolNames: META,
      callKey: "c_bad",
      now: 3000,
    });
    assert.equal(badPartial.outcome, "refused", "绝不允许只折前一半留下 50K 未折上下文");

    // 按完整前沿一次性折叠 -> b1 落定，块后 0 条滞留消息
    const okB1 = applyCompression({
      state: s1.state,
      messages: s1.messages,
      ranges: [{ startId: f1.startRef, endId: f1.endRef, summary: SUMMARY + " [PHASE-1]" }],
      config: o.acp,
      metaToolNames: META,
      callKey: "c_b1",
      now: 4000,
    });
    assert.equal(okB1.outcome, "applied", okB1.result);
    saveSession(o.sessionsDir, ctx.session, { state: okB1.state, cores: s1.messages, meta: s1.meta });

    // 阶段 3：继续追加到 110 轮（再次包含中段用户消息与大输出），验证期间每轮 b1 前缀逐字节完全不变且 0 次 CCR 改写
    let b1Prefix = null;
    let t = 5000;
    for (const nTurns of [60, 75, 90, 110]) {
      const bn = zcodeBody(nTurns, { size: 4200, midUserAt: 20 });
      bn.messages[10].content[0].content = toolText(25000, "giant_log");
      const rn = sendReq(bn, ctx, o, t);
      t += 1000;
      assert.equal(rn.info.folded, 0, `${nTurns} 轮时绝无 CCR 原地折叠`);
      const idx = rn.body.messages.findIndex((m) => JSON.stringify(m).includes("[PHASE-1]"));
      assert.ok(idx >= 0);
      const snap = JSON.stringify(rn.body.messages.slice(0, idx + 1));
      if (b1Prefix === null) b1Prefix = snap;
      else assert.equal(snap, b1Prefix, `${nTurns} 轮时 b1 及其前缀必须逐字节不变`);
      feedUsage(ctx, o, 15000 + (nTurns - 55) * 1400, 400);
    }

    // 阶段 4：第 2 次满前沿追加折出 b2，确认 b2 紧接在 b1 之后、且 b1 前缀依然逐字节不变
    const s2 = loadSession(o.sessionsDir, ctx.session);
    const f2 = frontierOf(s2.messages, s2.state, o.acp);
    assert.ok(f2, "应存在第 2 阶段连续前沿");
    const okB2 = applyCompression({
      state: s2.state,
      messages: s2.messages,
      ranges: [{ startId: f2.startRef, endId: f2.endRef, summary: SUMMARY + " [PHASE-2]" }],
      config: o.acp,
      metaToolNames: META,
      callKey: "c_b2",
      now: 10000,
    });
    assert.equal(okB2.outcome, "applied", okB2.result);
    saveSession(o.sessionsDir, ctx.session, { state: okB2.state, cores: s2.messages, meta: s2.meta });

    const bFinal = zcodeBody(112, { size: 4200, midUserAt: 20 });
    bFinal.messages[10].content[0].content = toolText(25000, "giant_log");
    const rFinal = sendReq(bFinal, ctx, o, 11000);
    assertStillValid(rFinal.body, "anthropic", bFinal);
    const serialized = JSON.stringify(rFinal.body.messages);
    const pos1 = serialized.indexOf("[PHASE-1]");
    const pos2 = serialized.indexOf("[PHASE-2]");
    assert.ok(pos1 > 0 && pos2 > pos1, "b2 必须严格追加在 b1 之后");
    // 两个块之间没有任何被跳过的旧工具输出
    assert.equal(serialized.slice(pos1, pos2).includes("tool_result"), false, "b1 与 b2 之间绝不能夹杂未折原文");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("跨越 b1 边界的残留原子（迟到的并行 tool_result）跳过而不自相矛盾死锁", () => {
  const config = resolveAcpConfig({});
  const state = initialAcpState();

  // 构造前半段：首条固定 user + 20 轮常规工具 + 一组并行调用（2 个 tool_use，第 1 阶段只先到了第 1 个 tool_result）
  const baseMsgs = [
    { role: "user", content: [{ type: "text", text: "<system-reminder>env</system-reminder>" }, { type: "text", text: "task" }] },
  ];
  for (let i = 0; i < 20; i++) {
    baseMsgs.push({ role: "assistant", content: [{ type: "tool_use", id: "t_" + i, name: "Read", input: { file_path: "/f" + i } }] });
    baseMsgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t_" + i, content: toolText(900, "r" + i) }] });
  }
  baseMsgs.push({
    role: "assistant",
    content: [
      { type: "tool_use", id: "par_a", name: "Read", input: { file_path: "/pa" } },
      { type: "tool_use", id: "par_b", name: "Read", input: { file_path: "/pb" } },
    ],
  });
  const stage1Body = {
    model: "claude-sonnet-4-6",
    system: "SYS",
    messages: [...baseMsgs, { role: "user", content: [{ type: "tool_result", tool_use_id: "par_a", content: toolText(600, "pa") }] }],
  };
  const t1 = advanceTurn(stage1Body, state, config, { injectNudge: false });
  const f1 = frontierOf(t1.cores, state, config);
  assert.ok(f1);
  const ok1 = applyCompression({
    state,
    messages: t1.cores,
    ranges: [{ startId: f1.startRef, endId: f1.endRef, summary: SUMMARY + " [S1]" }],
    config,
    metaToolNames: META,
    callKey: "c_straddle_1",
    now: 1,
  });
  assert.equal(ok1.outcome, "applied", ok1.result);

  // 第 2 阶段：迟到的 par_b 结果补入（与已在 b1 里的 par_a/par_b 调用属同一原子），后面再追加 20 轮新对话
  const stage2Msgs = [
    ...baseMsgs,
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "par_a", content: toolText(600, "pa") },
        { type: "tool_result", tool_use_id: "par_b", content: toolText(600, "pb") },
      ],
    },
  ];
  for (let i = 20; i < 40; i++) {
    stage2Msgs.push({ role: "assistant", content: [{ type: "tool_use", id: "t_" + i, name: "Read", input: { file_path: "/f" + i } }] });
    stage2Msgs.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "t_" + i, content: toolText(900, "r" + i) }] });
  }
  const stage2Body = { model: "claude-sonnet-4-6", system: "SYS", messages: stage2Msgs };
  const t2 = advanceTurn(stage2Body, ok1.state, config, { injectNudge: false });
  const f2 = frontierOf(t2.cores, ok1.state, config);
  assert.ok(f2, "后续新对话应产出合法前沿");
  assert.ok(f2.startIndex >= f2.frontierMinIndex, "frontier.startIndex 绝不能倒退到已有 b1 覆盖区之前");

  const ok2 = applyCompression({
    state: ok1.state,
    messages: t2.cores,
    ranges: [{ startId: f2.startRef, endId: f2.endRef, summary: SUMMARY + " [S2]" }],
    config,
    metaToolNames: META,
    callKey: "c_straddle_2",
    now: 2,
  });
  assert.equal(ok2.outcome, "applied", `computeFrontierRange 推荐的前沿必须可被 applyCompression 无死锁接受：${ok2.result}`);
  assert.equal(ok2.state.blocks.length, 2);
});

