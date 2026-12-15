// 模型把 compress 调用写成回复正文（低思考档的折叠轮偶发）：识别、退出视图、不计入步数、补执行、网关熔断、nudge 文案。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  recoverTextToolCalls,
  processTurn,
  applyCompression,
  anthropicToCore,
  resolveAcpConfig,
  initialAcpState,
  renderNudgeText,
  computeFrontierRange,
  buildCompressibleRanges,
  computeAtomIds,
  callKeyOfContent,
  droppedCompressTurns,
  parseTextToolCall,
  findTextToolCalls,
  isTextToolCall,
  refToIndex,
  indexToRef,
  SUMMARY_HEADER,
} from "../switchman.acp.index.js";
import { computeProtection } from "../switchman.acp.protect.js";
import { numericRefOf } from "../switchman.acp.message.js";
import { runSummaryRequest, recordUsage, formatSummaryLog } from "../switchman.gateway.js";
import { resolveOptions } from "../switchman.options.js";
import { loadSession, resetSessionCaches } from "../switchman.session.js";
import { toolText } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFIX = "mcp__plugin_switchman_switchman-zcode__";
const COMPRESS = PREFIX + "compress";
const META = new Set([COMPRESS]);
const LIMIT = 500000;

/** 把参数写成模型照抄的样子：工具名(JSON) */
function blobText(args) {
  return COMPRESS + "(" + JSON.stringify(args) + ")";
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switchman-textcall-"));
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

/** 首条用户消息 + N 轮工具往返的 Anthropic 请求体（ZCode 形态：声明了四个摘要工具） */
function zcodeBody(turns, size = 4200) {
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
    const id = "toolu_" + String(i + 1).padStart(4, "0");
    messages.push({ role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/src/f${i}.js` } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: toolText(size, "t" + i) }] });
  }
  return {
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    system: [{ type: "text", text: "You are a helpful coding assistant." }],
    tools: ["compress", "decompress", "search_context", "acp_status"].map((name) => ({ name: PREFIX + name, description: name, input_schema: { type: "object", properties: {} } })),
    messages,
  };
}

/** 请求末尾追加「模型写成正文的那次回复」与用户的下一条消息 */
function withBlob(body, content) {
  const out = JSON.parse(JSON.stringify(body));
  out.messages.push({ role: "assistant", content: [{ type: "text", text: blobText({ content }) }] });
  out.messages.push({ role: "user", content: [{ type: "text", text: "继续" }] });
  return out;
}

/** 只追加用户的下一条消息（对照组：没有那一坨正文） */
function withoutBlob(body) {
  const out = JSON.parse(JSON.stringify(body));
  out.messages.push({ role: "user", content: [{ type: "text", text: "继续" }] });
  return out;
}

/** 写回的请求里还有没有「模型写成正文的那次调用」（补建块后摘要是用户侧消息，不算） */
function blobIn(body) {
  return body.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes(COMPRESS + "("));
}

/** 走到「首次强制 nudge」那一轮：建会话 → 实报 15K 钉参考水位 → 长到实报 85K → 下一次请求触发 nudge */
function reachNudge(o, ctx, now) {
  assert.ok(sendReq(zcodeBody(10), ctx, o, now));
  feedUsage(ctx, o, 15000, 500);
  assert.ok(sendReq(zcodeBody(54), ctx, o, now + 500));
  feedUsage(ctx, o, 85000, 500);
  return sendReq(zcodeBody(55), ctx, o, now + 1000);
}

const CTX = { protocol: "anthropic", agent: "zcode", model: "claude-sonnet-4-6", session: "s_text" };

function contextOf(messages, state, config, metaToolNames = META) {
  const atomIds = computeAtomIds(messages);
  return { atomIds, protection: computeProtection(messages, state, config, atomIds, metaToolNames), metaToolNames };
}

function frontierOf(messages, state, config) {
  return computeFrontierRange(messages, state, config, contextOf(messages, state, config));
}

/** 转核心消息并分配 ref（模拟一次不触发 nudge 的请求） */
function turn(body, state, config) {
  const { cores } = anthropicToCore(body);
  const result = processTurn({ messages: cores, state, config, limit: LIMIT, tokenCount: 0, tokenCountSource: "usage", compressToolName: COMPRESS });
  return { cores, result };
}

function summaryOf(range, topic) {
  return `${range} ${topic}\n- 已调研缓存与折叠链路，结论与关键路径见下。\n- 前沿计算、保护区、应用校验三处均已核对，未发现遗漏。`;
}

// ——— 解析器 ———

test("parseTextToolCall：只认「完整工具名(JSON 对象)」整条就是一次调用的正文", () => {
  const args = { content: "m00002–m00055 调研\n- 摘要正文" };
  const line = blobText(args);
  assert.deepEqual(parseTextToolCall(line, [COMPRESS]), { name: COMPRESS, args });
  // 首尾空白、换行、代码围栏、反引号包裹都剥掉
  assert.deepEqual(parseTextToolCall("\n  " + line + "\n", [COMPRESS]), { name: COMPRESS, args }, "首尾空白");
  assert.deepEqual(parseTextToolCall("```\n" + line + "\n```", [COMPRESS]), { name: COMPRESS, args }, "代码围栏");
  assert.deepEqual(parseTextToolCall("`" + line + "`", [COMPRESS]), { name: COMPRESS, args }, "反引号");
  assert.deepEqual(parseTextToolCall(COMPRESS + "  ( " + JSON.stringify(args) + " )", [COMPRESS]), { name: COMPRESS, args }, "名字与括号之间有空白");
  // 只放宽「单键无引号字面量」这一种写法
  assert.deepEqual(parseTextToolCall(COMPRESS + '({content:"m00002–m00055 调研\\n- 摘要正文"})', [COMPRESS]), { name: COMPRESS, args }, "单键无引号");
  // 候选名可以是 Set；命中哪个就返回哪个
  const hit = parseTextToolCall(PREFIX + "other(" + JSON.stringify({ k: 1 }) + ")", new Set([COMPRESS, PREFIX + "other"]));
  assert.equal(hit && hit.name, PREFIX + "other");

  // 不算调用的：裸名、名前有别的内容、名字后不是括号、叙述、非对象
  for (const bad of [
    "compress(" + JSON.stringify(args) + ")",
    "我来调用 " + line,
    COMPRESS + "x(" + JSON.stringify(args) + ")",
    COMPRESS + " " + JSON.stringify(args),
    COMPRESS + "([1,2])",
    COMPRESS + '("text")',
    COMPRESS + "({" + JSON.stringify(args),
    "下面开始总结：一、二、三。",
    "",
  ]) {
    assert.equal(parseTextToolCall(bad, [COMPRESS]), null, JSON.stringify(bad.slice(0, 40)));
  }
  assert.equal(parseTextToolCall(line, []), null, "没有候选名");
  assert.equal(parseTextToolCall(line, undefined), null, "没给候选名");
});

test("findTextToolCalls / isTextToolCall：只看 assistant 的正文核心，工具调用与用户消息里的一模一样的文本不算", () => {
  const line = blobText({ content: "m00002–m00055 调研\n- 摘要正文" });
  const messages = [
    { id: "u1", role: "user", contentType: "text", text: line },
    { id: "a1", role: "assistant", contentType: "text", text: line },
    { id: "t1", role: "assistant", contentType: "tool-call", toolName: COMPRESS, toolCallId: "c1", input: { content: "x" }, text: line },
    { id: "a2", role: "assistant", contentType: "text", text: "普通回复" },
    { id: "r1", role: "assistant", contentType: "reasoning", text: line },
    { id: "x1", role: "user", contentType: "tool-result", toolCallId: "c1", toolName: COMPRESS, text: line },
  ];
  assert.deepEqual(findTextToolCalls(messages, META).map((f) => f.i), [1]);
  assert.equal(isTextToolCall(messages[1], META), true);
  assert.equal(isTextToolCall(messages[3], META), false);
  assert.equal(isTextToolCall(messages[0], META), false, "用户贴出来的同款文本不是模型写的调用");
});

// ——— 退出视图 ———

test("droppedCompressTurns：正文形式的调用整轮退出视图（连同同一段里写摘要的思考），还没完成的真实调用照旧保留", () => {
  const line = blobText({ content: "m00001–m00002 主题\n- 摘要" });
  const state = initialAcpState();
  const messages = [
    { id: "u1", role: "user", contentType: "text", text: "任务" },
    { id: "r1", role: "assistant", contentType: "reasoning", text: "DRAFT" },
    { id: "a1", role: "assistant", contentType: "text", text: line },
    { id: "u2", role: "user", contentType: "text", text: "继续" },
    { id: "t1", role: "assistant", contentType: "tool-call", toolName: COMPRESS, toolCallId: "c1", input: { content: "m00001–m00002 主题\n- 摘要" } },
    { id: "x1", role: "user", contentType: "tool-result", toolCallId: "c1", toolName: COMPRESS, text: "No blocks created." },
  ];
  const dropped = droppedCompressTurns(messages, META, state);
  assert.deepEqual([...dropped].sort(), ["a1", "r1"]);
  assert.equal(isTextToolCall(messages[2], META), true);

  // 同一段里还有别的调用留在视图时，思考不动（带着工具调用的那一轮要带着自己的思考）
  const shared = [
    { id: "u1", role: "user", contentType: "text", text: "任务" },
    { id: "r2", role: "assistant", contentType: "reasoning", text: "DRAFT_SHARED" },
    { id: "k1", role: "assistant", contentType: "tool-call", toolName: "Read", toolCallId: "k1", input: {} },
    { id: "a2", role: "assistant", contentType: "text", text: line },
    { id: "kx", role: "user", contentType: "tool-result", toolCallId: "k1", toolName: "Read", text: "ok" },
  ];
  assert.deepEqual([...droppedCompressTurns(shared, META, state)].sort(), ["a2"]);

  // 给用户讲解的回复不是调用，不退出
  const plain = [
    { id: "u1", role: "user", contentType: "text", text: "任务" },
    { id: "a3", role: "assistant", contentType: "text", text: "我会调用 " + COMPRESS + " 工具来压缩，参数是 content。" },
  ];
  assert.equal(droppedCompressTurns(plain, META, state).size, 0);
});

// ——— 不算一步、不可折 ———

test("保护区与前沿：正文形式的调用不算模型的一步，出现后前沿不变；不留尾时也不会被折进摘要", () => {
  const config = resolveAcpConfig({});
  const s1 = initialAcpState();
  const base = turn(zcodeBody(8, 1200), s1, config);
  const fr1 = frontierOf(base.cores, s1, config);
  assert.ok(fr1, "8 轮 enough");

  // 下一次请求：多了那一坨正文和用户的下一条消息
  const body2 = withBlob(zcodeBody(8, 1200), summaryOf(fr1.startRef + "–" + fr1.endRef, "早期调研"));
  const s2 = JSON.parse(JSON.stringify(s1));
  const next = turn(body2, s2, config);
  const fr2 = frontierOf(next.cores, s2, config);
  assert.deepEqual([fr2.startRef, fr2.endRef], [fr1.startRef, fr1.endRef], "前沿不因正文形式调用而缩短");
  assert.equal(fr2.chars, fr1.chars);

  // 对照：不告诉保护区工具名（旧算法）时那一坨被当成一步，保护尾整体前移一步，前沿就变短了
  const old = computeProtection(next.cores, s2, config, computeAtomIds(next.cores));
  const fr3 = computeFrontierRange(next.cores, s2, config, { atomIds: computeAtomIds(next.cores), protection: old, metaToolNames: META });
  assert.ok(refToIndex(fr3.endRef) > refToIndex(fr2.endRef), "旧算法下保护尾前移、前沿缩短");

  // 不留尾时前沿会一直伸到末尾：那一坨不可折，前沿跨过它但不会把它算进去
  const flat = resolveAcpConfig({ preserveRecentSteps: 0 });
  const s3 = JSON.parse(JSON.stringify(s2));
  turn(body2, s3, flat);
  const fr4 = frontierOf(next.cores, s3, flat);
  const atomIds = computeAtomIds(next.cores);
  const blob = next.cores[next.cores.length - 2];
  const blobRef = numericRefOf(s3, blob);
  assert.ok(blobRef, "那一坨已经领了数字 ref（修复前写入的会话也是这样）");
  assert.equal(fr4.foldableAtoms.includes(atomIds[next.cores.length - 2]), false, "正文形式调用的原子不可折");
  const s5 = initialAcpState();
  const clean = turn(withoutBlob(zcodeBody(8, 1200)), s5, flat);
  assert.equal(fr4.chars, frontierOf(clean.cores, s5, flat).chars, "前沿体量里没有那一坨");
  const ranges = buildCompressibleRanges(next.cores, s3, flat, contextOf(next.cores, s3, flat));
  assert.equal(ranges.compressible[0].endRef, fr4.endRef);
});

// ——— 补执行 ———

test("recoverTextToolCalls：按与真实调用相同的校验补建块，每个调用只处理一次", () => {
  const config = resolveAcpConfig({});
  const s1 = initialAcpState();
  const base = turn(zcodeBody(8, 1200), s1, config);
  const fr1 = frontierOf(base.cores, s1, config);
  const content = summaryOf(fr1.startRef + "–" + fr1.endRef, "早期调研");

  // 写下那份摘要之后前沿又长了一轮：留尾不算缺口，照样建块
  const s2 = JSON.parse(JSON.stringify(s1));
  const grown = turn(withBlob(zcodeBody(9, 1200), content), s2, config);
  const strict = applyCompression({ state: s2, messages: grown.cores, ranges: [{ startId: fr1.startRef, endId: fr1.endRef, summary: content }], config, metaToolNames: META, callKey: callKeyOfContent({ content }), now: 1 });
  assert.equal(strict.blocksCreated, 0, "真实调用仍然必须覆盖整个前沿");
  assert.match(strict.result, /ENTIRE frontier range/);
  const out = recoverTextToolCalls({ state: s2, messages: grown.cores, config, compressToolName: COMPRESS, now: 1 });
  assert.equal(out.applied, 1);
  assert.deepEqual(out.handled.map((h) => h.status), ["applied"]);
  assert.equal(out.state.blocks.length, 1);
  assert.equal(out.state.blocks[0].endRef, fr1.endRef, "块只盖住摘要实际写到的范围，留尾留给下一次折叠");

  // 备忘录：同一份正文再出现也不重复处理
  const again = recoverTextToolCalls({ state: out.state, messages: grown.cores, config, compressToolName: COMPRESS, now: 2 });
  assert.deepEqual(again.handled, []);
  assert.equal(again.applied, 0);

  // 跳过前沿起点（中间留缺口）被拒：不建块，状态里只有备忘录
  const skip = indexToRef(refToIndex(fr1.startRef) + 2) + "–" + fr1.endRef;
  const s4 = initialAcpState();
  const bad = turn(withBlob(zcodeBody(8, 1200), summaryOf(skip, "缺口")), s4, config);
  const refused = recoverTextToolCalls({ state: s4, messages: bad.cores, config, compressToolName: COMPRESS, now: 1 });
  assert.deepEqual(refused.handled.map((h) => h.status), ["refused"]);
  assert.equal(refused.state.blocks.length, 0);
  assert.equal(refused.state.meta.textCalls[callKeyOfContent({ content: summaryOf(skip, "缺口") })], "refused");

  // 参数根本不是 compress 的参数：记 invalid
  const s5 = initialAcpState();
  const junk = turn(withBlob(zcodeBody(8, 1200), "占位"), s5, config);
  junk.cores[junk.cores.length - 2].text = blobText({ note: "不是参数" });
  const invalid = recoverTextToolCalls({ state: s5, messages: junk.cores, config, compressToolName: COMPRESS, now: 1 });
  assert.deepEqual(invalid.handled.map((h) => h.status), ["invalid"]);
  assert.equal(invalid.state.blocks.length, 0);

  // 没有 compress 工具名就不找
  const none = recoverTextToolCalls({ state: s1, messages: grown.cores, config, compressToolName: "", now: 1 });
  assert.deepEqual(none.handled, []);
});

test("recoverTextToolCalls：多坨并存时从最新一坨试起，其余按已覆盖记 refused；入参 state 对象不被改动", () => {
  const config = resolveAcpConfig({});
  const s1 = initialAcpState();
  const fr1 = frontierOf(turn(zcodeBody(8, 1200), s1, config).cores, s1, config);
  const s2 = initialAcpState();
  const fr2 = frontierOf(turn(zcodeBody(9, 1200), s2, config).cores, s2, config);
  assert.equal(fr2.startRef, fr1.startRef);
  assert.ok(refToIndex(fr2.endRef) > refToIndex(fr1.endRef), "多走一轮后前沿更长");

  // 每次重试时 nudge 给的前沿都比上一次长：先写的 A 窄、后写的 B 宽
  const contentA = summaryOf(fr1.startRef + "–" + fr1.endRef, "第一次");
  const contentB = summaryOf(fr2.startRef + "–" + fr2.endRef, "第二次");
  const s3 = initialAcpState();
  const two = turn(withBlob(withBlob(zcodeBody(9, 1200), contentA), contentB), s3, config);
  const out = recoverTextToolCalls({ state: s3, messages: two.cores, config, compressToolName: COMPRESS, now: 1 });
  assert.equal(out.applied, 1);
  assert.deepEqual(out.handled.map((h) => h.status), ["applied", "refused"], "最新一坨先建块，早一坨的范围已被覆盖");
  assert.equal(out.handled[0].key, callKeyOfContent({ content: contentB }));
  assert.ok(out.handled[0].at > out.handled[1].at, "handled 按处理顺序（最新在前）");
  assert.equal(out.state.blocks.length, 1);
  assert.equal(out.state.blocks[0].endRef, fr2.endRef, "块盖住最新那份摘要写到的整个前沿");
  assert.deepEqual(Object.values(out.state.meta.textCalls).sort(), ["applied", "refused"]);
  assert.equal(s3.meta.textCalls, undefined, "入参 state 没有被写入备忘录");
  assert.notEqual(out.state, s3);

  // 全部被拒时同样只改返回值，不动入参
  const s4 = initialAcpState();
  const skip = indexToRef(refToIndex(fr1.startRef) + 2) + "–" + fr1.endRef;
  const badContent = summaryOf(skip, "缺口");
  const bad = turn(withBlob(zcodeBody(8, 1200), badContent), s4, config);
  const refused = recoverTextToolCalls({ state: s4, messages: bad.cores, config, compressToolName: COMPRESS, now: 1 });
  assert.deepEqual(refused.handled.map((h) => h.status), ["refused"]);
  assert.equal(refused.state.meta.textCalls[callKeyOfContent({ content: badContent })], "refused");
  assert.equal(s4.meta.textCalls, undefined, "被拒时也不写入入参 state");
  assert.notEqual(refused.state, s4);
});

// ——— 网关端到端 ———

test("端到端：折叠轮的回复是一坨正文 → 下一次请求补建块、从请求里摘掉、该会话不再降思考", () => {
  const dir = tmpDir();
  resetSessionCaches();
  try {
    const o = optsOf(dir);
    const now = 1_700_000_000_000;
    const r2 = reachNudge(o, CTX, now);
    assert.equal(r2.info.nudge, 1, "前置：这一轮带 nudge");

    // nudge 文案：必须是真实工具调用，不再给出可以被抄成正文的调用样子
    const nudge = JSON.stringify(r2.body.messages[r2.body.messages.length - 1]);
    assert.equal(nudge.includes("Exact call shape"), false);
    assert.equal(nudge.includes("({ content:"), false);
    assert.ok(nudge.includes("REAL tool call"), "写明必须是真实工具调用");
    assert.ok(nudge.includes("reply text"), "写明不能写成回复正文");
    assert.ok(nudge.includes("tool_use"), "anthropic 附注：以 tool_use 块发送");
    for (const tier of [2, 3]) {
      const t = renderNudgeText({ tier, attempts: 1, breakdown: null }, { toolName: COMPRESS, protocol: "anthropic" }).text;
      assert.ok(t.includes("REQUIRED CALL NOW: a REAL tool call to `" + COMPRESS + "`"), "T" + tier + " 的调用指令");
      assert.equal(t.includes("({ content:"), false, "T" + tier + " 不再有文本形式的调用样子");
    }

    const config = resolveAcpConfig(o.acp);
    const loaded = loadSession(o.sessionsDir, CTX.session);
    const fr = frontierOf(loaded.messages, loaded.state, config);
    assert.ok(fr, "前沿存在");
    const content = summaryOf(fr.startRef + "–" + fr.endRef, "早期调研");

    const b3 = withBlob(zcodeBody(55), content);
    const r3 = sendReq(b3, CTX, o, now + 1500);
    assert.equal(r3.info.textCalls, 1);
    assert.equal(r3.info.textCallApplied, 1);
    assert.equal(r3.info.blocks, 1, "补建了一个块");
    assert.equal(r3.info.nudge, null, "折叠完成后不再追打");
    assert.ok(blobIn(b3), "前置：请求里带着那一坨");
    const flat = JSON.stringify(r3.body);
    assert.equal(blobIn(r3.body), false, "那一坨不在请求里");
    assert.ok(flat.includes(SUMMARY_HEADER), "摘要原位出现");
    assertStillValid(r3.body, "anthropic", b3, "补执行后写回的请求体");
    assert.match(formatSummaryLog(r3.info), /text-call 1\(applied 1\)/);

    const saved = loadSession(o.sessionsDir, CTX.session);
    assert.equal(saved.state.blocks.length, 1);
    assert.equal(saved.state.blocks[0].startRef, fr.startRef);
    assert.equal(saved.state.blocks[0].endRef, fr.endRef);
    assert.equal(saved.state.meta.thinkingUnsupported, true, "该会话之后不再降思考");
    assert.equal(saved.state.meta.textCalls[callKeyOfContent({ content })], "applied");

    // 同一批消息再来一次：备忘录已记，不重复处理
    const r4 = sendReq(b3, CTX, o, now + 2500);
    assert.equal(r4.info.textCalls, 0);
    assert.equal(r4.info.blocks, 1);
    assert.equal(blobIn(r4.body), false, "那一坨照样不在请求里");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端：那一坨的摘要范围不合法 → 不建块、nudge 照旧、仍然摘掉并熔断降档", () => {
  const dir = tmpDir();
  resetSessionCaches();
  try {
    const o = optsOf(dir);
    const now = 1_700_000_000_000;
    const r2 = reachNudge(o, CTX, now);
    assert.equal(r2.info.nudge, 1, "前置：这一轮带 nudge");
    const config = resolveAcpConfig(o.acp);
    const loaded = loadSession(o.sessionsDir, CTX.session);
    const fr = frontierOf(loaded.messages, loaded.state, config);
    const content = summaryOf(indexToRef(refToIndex(fr.startRef) + 40) + "–" + fr.endRef, "缺口");

    const b3 = withBlob(zcodeBody(55), content);
    const r3 = sendReq(b3, CTX, o, now + 1500);
    assert.equal(r3.info.textCalls, 1);
    assert.equal(r3.info.textCallApplied, 0);
    assert.equal(r3.info.blocks, 0);
    assert.equal(r3.info.nudge, 1, "压缩没做成，nudge 还在");
    assert.equal(r3.info.nudgeAttempts, 2, "补执行失败不会多记一次追打");
    const flat = JSON.stringify(r3.body);
    assert.equal(blobIn(r3.body), false, "不合法的那一坨同样不在请求里");
    assert.equal(flat.includes("已调研缓存与折叠链路"), false, "没有建块，摘要正文也不会以别的形式出现");
    assert.ok(flat.includes("MANDATORY COMPRESSION"), "nudge 还在请求里");
    assertStillValid(r3.body, "anthropic", b3, "补执行被拒后写回的请求体");

    const saved = loadSession(o.sessionsDir, CTX.session);
    assert.equal(saved.state.blocks.length, 0);
    assert.equal(saved.state.meta.thinkingUnsupported, true);
    assert.equal(saved.state.meta.textCalls[callKeyOfContent({ content })], "refused");
    assert.match(formatSummaryLog(r3.info), /text-call 1\(applied 0\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
