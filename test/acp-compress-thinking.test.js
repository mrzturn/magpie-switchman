// 折叠轮降思考（compressThinking）：配置夹取、四协议请求体改写、网关只在带 nudge 的那一轮生效、异常自动熔断。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAcpConfig } from "../switchman.acp.config.js";
import { applyCompressThinking, thinkingShapeOf, LOW_THINKING_BUDGET } from "../switchman.acp.thinking.js";
import { runSummaryRequest, recordUsage, formatSummaryLog } from "../switchman.gateway.js";
import { resolveOptions } from "../switchman.options.js";
import { loadSession, resetSessionCaches } from "../switchman.session.js";
import { toolText } from "./fixtures.js";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREFIX = "mcp__plugin_switchman_switchman-zcode__";
const COMPRESS = PREFIX + "compress";
const TOOL_NAMES = ["compress", "decompress", "search_context", "acp_status"].map((n) => PREFIX + n);

/** ZCode 对 GLM-5.4 实际发出的形状：thinking 只有开关，档位在 output_config.effort */
const ZCODE_EFFORT = ["low", "high", "max"];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switchman-compress-thinking-"));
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

/** N 轮工具往返的 Anthropic 请求体，带上 ZCode 式的思考参数（thinking 开关 + output_config.effort） */
function zcodeBody(turns, { size = 4200, thinking = { type: "enabled" }, effort = "max" } = {}) {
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
  const body = {
    model: "claude-sonnet-4-6",
    max_tokens: 4096,
    system: [{ type: "text", text: "You are a helpful coding assistant." }],
    tools: TOOL_NAMES.map((name) => ({ name, description: name, input_schema: { type: "object", properties: {} } })),
    messages,
  };
  if (thinking) body.thinking = thinking;
  if (effort) body.output_config = { effort };
  return body;
}

/** 在请求体末尾追加几条消息（模拟上一轮模型的回复与用户的新消息） */
function followedBy(body, ...messages) {
  return { ...body, messages: body.messages.concat(messages) };
}

/** 上一轮模型只回了一段正文、没有发任何工具调用 */
const TEXT_REPLY = { role: "assistant", content: [{ type: "text", text: "好的，我现在开始压缩上下文。" }] };
const USER_GO_ON = { role: "user", content: [{ type: "text", text: "继续" }] };

/** 走到「首次强制 nudge」那一轮：建会话 → 实报 15K 钉参考水位 → 长到实报 85K → 下一次请求触发 nudge */
function reachNudge(o, ctx, now) {
  assert.ok(sendReq(zcodeBody(10), ctx, o, now));
  feedUsage(ctx, o, 15000, 500);
  assert.ok(sendReq(zcodeBody(54), ctx, o, now + 500));
  feedUsage(ctx, o, 85000, 500);
  return sendReq(zcodeBody(55), ctx, o, now + 1000);
}

const CTX = { protocol: "anthropic", agent: "zcode", model: "claude-sonnet-4-6", session: "s_think" };

test("配置：compressThinking 默认 min（当前模型支持的最低档），low 是 min 的旧名，只认 min / off / keep，非法值回默认", () => {
  assert.equal(resolveAcpConfig({}).compressThinking, "min");
  for (const v of ["min", "off", "keep"]) assert.equal(resolveAcpConfig({ compressThinking: v }).compressThinking, v);
  assert.equal(resolveAcpConfig({ compressThinking: "low" }).compressThinking, "min", "旧名 low 归一为 min");
  for (const v of ["HIGH", "", 3, null, undefined]) {
    assert.equal(resolveAcpConfig({ compressThinking: v }).compressThinking, "min", String(v));
  }
});

test("applyCompressThinking · anthropic：ZCode 的 enabled + output_config.effort 形状降到最低档，已是低档或没有思考参数时不动", () => {
  for (const effort of ZCODE_EFFORT) {
    const body = { max_tokens: 4096, thinking: { type: "enabled" }, output_config: { effort } };
    const changed = applyCompressThinking("anthropic", body, "min");
    assert.deepEqual(body, { max_tokens: 4096, thinking: { type: "enabled" }, output_config: { effort: "low" } }, effort);
    assert.deepEqual(changed, effort === "low" ? [] : ["output_config.effort"], effort);
  }
  // adaptive 思考只有 effort 这一个旋钮：请求没带时补一个
  const adaptive = { thinking: { type: "adaptive" } };
  assert.deepEqual(applyCompressThinking("anthropic", adaptive, "min"), ["output_config.effort"]);
  assert.deepEqual(adaptive, { thinking: { type: "adaptive" }, output_config: { effort: "low" } });
  assert.deepEqual(applyCompressThinking("anthropic", adaptive, "min"), [], "补过一次之后再调不动");

  // 没有思考参数 / 本来就关着 / 本来就是最低档：请求体逐字节不变
  for (const body of [{ max_tokens: 4096 }, { thinking: { type: "disabled" } }, { thinking: { type: "enabled" }, output_config: { effort: "low" } }]) {
    const before = structuredClone(body);
    assert.deepEqual(applyCompressThinking("anthropic", body, "min"), []);
    assert.deepEqual(body, before);
  }
  // keep（以及其它不认识的值）：不动
  const keep = { thinking: { type: "enabled" }, output_config: { effort: "max" } };
  assert.deepEqual(applyCompressThinking("anthropic", keep, "keep"), []);
  assert.deepEqual(applyCompressThinking("anthropic", keep, undefined), []);
  assert.deepEqual(keep.output_config, { effort: "max" });
});

test("applyCompressThinking · anthropic：enabled + budget_tokens 把预算降到低档，且不超过 max_tokens - 1", () => {
  const cases = [
    { max_tokens: 4096, budget: 32000, want: LOW_THINKING_BUDGET },
    { max_tokens: 4096, budget: 1500, want: 1500 }, // 已低于低档预算：不动
    { max_tokens: 2000, budget: 32000, want: 1999 }, // 输出上限比低档预算小：贴着上限降
    { max_tokens: 1000, budget: 32000, want: 32000 }, // 上限放不下协议下限 1024：不动
  ];
  for (const c of cases) {
    const body = { max_tokens: c.max_tokens, thinking: { type: "enabled", budget_tokens: c.budget } };
    const changed = applyCompressThinking("anthropic", body, "min");
    assert.equal(body.thinking.budget_tokens, c.want, JSON.stringify(c));
    assert.deepEqual(changed, c.want === c.budget ? [] : ["thinking.budget_tokens"]);
  }
  // 预算与档位同时存在：两个都降
  const both = { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 32000 }, output_config: { effort: "high" } };
  assert.deepEqual(applyCompressThinking("anthropic", both, "min"), ["output_config.effort", "thinking.budget_tokens"]);
  assert.deepEqual(both, { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: LOW_THINKING_BUDGET }, output_config: { effort: "low" } });
});

test("applyCompressThinking · anthropic：off 关闭思考并摘掉档位；只有开关没有档位的模型 min 也退到关闭", () => {
  // off：thinking 关掉，effort 一并摘掉；output_config 里没有别的字段就整个删掉
  const off = { thinking: { type: "enabled" }, output_config: { effort: "max" } };
  assert.deepEqual(applyCompressThinking("anthropic", off, "off"), ["thinking", "output_config.effort"]);
  assert.deepEqual(off, { thinking: { type: "disabled" } });
  // output_config 还有别的字段（如 format）时只摘 effort
  const offMore = { thinking: { type: "adaptive" }, output_config: { effort: "high", format: { type: "json_schema" } } };
  assert.deepEqual(applyCompressThinking("anthropic", offMore, "off"), ["thinking", "output_config.effort"]);
  assert.deepEqual(offMore, { thinking: { type: "disabled" }, output_config: { format: { type: "json_schema" } } });
  // off 且带预算
  const offBudget = { thinking: { type: "enabled", budget_tokens: 32000 } };
  assert.deepEqual(applyCompressThinking("anthropic", offBudget, "off"), ["thinking"]);
  assert.deepEqual(offBudget, { thinking: { type: "disabled" } });
  // GLM 式只有开关：min 没有档位可降 → 退到关闭（模型支持的最低档就是关）
  for (const mode of ["min", "low", "off"]) {
    const bare = { thinking: { type: "enabled" } };
    assert.deepEqual(applyCompressThinking("anthropic", bare, mode), ["thinking"], mode);
    assert.deepEqual(bare, { thinking: { type: "disabled" } }, mode);
  }
  // 已经关着：off 也不动
  const offDone = { thinking: { type: "disabled" } };
  assert.deepEqual(applyCompressThinking("anthropic", offDone, "off"), []);
  assert.deepEqual(offDone, { thinking: { type: "disabled" } });
});

test("applyCompressThinking · chat / responses / google：只改请求里已有的思考参数", () => {
  // chat：reasoning_effort 档位
  for (const [mode, want] of [["min", "low"], ["off", "none"]]) {
    const body = { reasoning_effort: "high" };
    assert.deepEqual(applyCompressThinking("chat", body, mode), ["reasoning_effort"], mode);
    assert.equal(body.reasoning_effort, want, mode);
  }
  // chat：OpenRouter 式 reasoning 对象（effort + max_tokens）
  for (const [mode, want] of [["min", { effort: "low", max_tokens: LOW_THINKING_BUDGET }], ["off", { effort: "none", max_tokens: 0 }]]) {
    const body = { reasoning: { effort: "medium", max_tokens: 8000 } };
    applyCompressThinking("chat", body, mode);
    assert.deepEqual(body.reasoning, want, mode);
  }
  // chat：GLM / DeepSeek 式开关，没有档位时 min 也只能关掉；有档位时留着开关只降档
  for (const mode of ["min", "off"]) {
    const bare = { thinking: { type: "enabled" } };
    assert.deepEqual(applyCompressThinking("chat", bare, mode), ["thinking"], mode);
    assert.deepEqual(bare, { thinking: { type: "disabled" } }, mode);
  }
  const both = { thinking: { type: "enabled" }, reasoning_effort: "high" };
  assert.deepEqual(applyCompressThinking("chat", both, "min"), ["reasoning_effort"]);
  assert.deepEqual(both, { thinking: { type: "enabled" }, reasoning_effort: "low" });
  assert.deepEqual(applyCompressThinking("chat", both, "off"), ["reasoning_effort", "thinking"]);
  assert.deepEqual(both, { thinking: { type: "disabled" }, reasoning_effort: "none" });
  // chat：minimal 已经不低于 low，min 不抬它
  const minimal = { reasoning_effort: "minimal" };
  assert.deepEqual(applyCompressThinking("chat", minimal, "min"), []);
  assert.equal(minimal.reasoning_effort, "minimal");

  // responses
  for (const [mode, want] of [["min", { effort: "low", max_output_tokens: LOW_THINKING_BUDGET }], ["off", { effort: "none", max_output_tokens: 0 }]]) {
    const body = { reasoning: { effort: "high", max_output_tokens: 5000 } };
    applyCompressThinking("responses", body, mode);
    assert.deepEqual(body.reasoning, want, mode);
  }

  // google：预算或档位二选一；只有档位时 min 与 off 都降到最低档 minimal（Gemini 3 关不掉思考）
  for (const [mode, want] of [["min", LOW_THINKING_BUDGET], ["off", 0]]) {
    const body = { generationConfig: { thinkingConfig: { thinkingBudget: 8000, includeThoughts: true } } };
    assert.deepEqual(applyCompressThinking("google", body, mode), ["generationConfig.thinkingConfig.thinkingBudget"], mode);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: want, includeThoughts: true }, mode);
  }
  for (const mode of ["min", "off"]) {
    const levelHigh = { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } };
    assert.deepEqual(applyCompressThinking("google", levelHigh, mode), ["generationConfig.thinkingConfig.thinkingLevel"], mode);
    assert.equal(levelHigh.generationConfig.thinkingConfig.thinkingLevel, "minimal", mode);
  }
  const levelMin = { generationConfig: { thinkingConfig: { thinkingLevel: "minimal" } } };
  assert.deepEqual(applyCompressThinking("google", levelMin, "min"), []);
  assert.equal(levelMin.generationConfig.thinkingConfig.thinkingLevel, "minimal", "已是最低档：不动");

  // 四协议：没有思考参数的请求体不变
  for (const protocol of ["chat", "responses", "google"]) {
    const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
    const before = structuredClone(body);
    for (const mode of ["min", "off"]) assert.deepEqual(applyCompressThinking(protocol, body, mode), [], protocol + mode);
    assert.deepEqual(body, before, protocol);
  }
  assert.deepEqual(applyCompressThinking("anthropic", null, "min"), []);
});

test("applyCompressThinking：旧名 low 与 min 的改写结果逐项相同", () => {
  const shapes = [
    ["anthropic", { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 32000 }, output_config: { effort: "max" } }],
    ["anthropic", { thinking: { type: "enabled" } }],
    ["chat", { reasoning_effort: "high", thinking: { type: "enabled" } }],
    ["responses", { reasoning: { effort: "high", max_output_tokens: 5000 } }],
    ["google", { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } }],
    ["google", { generationConfig: { thinkingConfig: { thinkingBudget: 8000 } } }],
  ];
  for (const [protocol, body] of shapes) {
    const asLow = structuredClone(body);
    const asMin = structuredClone(body);
    assert.deepEqual(applyCompressThinking(protocol, asLow, "low"), applyCompressThinking(protocol, asMin, "min"), protocol);
    assert.deepEqual(asLow, asMin, protocol);
  }
});

test("thinkingShapeOf：概括请求里的思考参数，折叠轮没降下来时写进日志", () => {
  assert.equal(thinkingShapeOf("anthropic", { thinking: { type: "enabled" }, output_config: { effort: "max" } }), "thinking=enabled effort=max");
  assert.equal(thinkingShapeOf("anthropic", { thinking: { type: "enabled", budget_tokens: 32000 } }), "thinking=enabled budget=32000");
  assert.equal(thinkingShapeOf("anthropic", { max_tokens: 10 }), "none");
  assert.equal(thinkingShapeOf("anthropic", null), "none");
  assert.equal(thinkingShapeOf("chat", { reasoning_effort: "high" }), "effort=high");
  assert.equal(thinkingShapeOf("chat", { thinking: { type: "enabled" } }), "thinking=enabled");
  assert.equal(thinkingShapeOf("responses", { reasoning: { effort: "medium", max_output_tokens: 5000 } }), "budget=5000 effort=medium");
  assert.equal(thinkingShapeOf("google", { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } }), "level=high");
  assert.equal(thinkingShapeOf("google", { generationConfig: { thinkingConfig: { thinkingBudget: 8000 } } }), "budget=8000");
});

test("端到端网关：默认只在带 nudge 的那一轮降到最低档；降档后同 ids 重试（上游 400）自动熔断并持久化，之后本会话不再改", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir); // 不配 acp：默认 min

    // 没带 nudge 的请求：思考参数原样
    const b1 = zcodeBody(10);
    const r1 = sendReq(b1, CTX, o, 1000);
    assert.ok(r1);
    assert.equal(r1.info.nudge, null);
    assert.deepEqual(r1.body.thinking, { type: "enabled" });
    assert.deepEqual(r1.body.output_config, { effort: "max" });
    assert.deepEqual(r1.info.thinking, []);
    feedUsage(CTX, o, 15000, 500);
    assert.ok(sendReq(zcodeBody(54), CTX, o, 1500));
    feedUsage(CTX, o, 85000, 500);

    // 首次强制 nudge：这一轮只要求写摘要 → effort 降到 low，消息内容不动
    const b2 = zcodeBody(55);
    const r2 = sendReq(b2, CTX, o, 2000);
    assert.equal(r2.info.nudge, 1);
    assert.deepEqual(r2.info.thinking, ["output_config.effort"]);
    assert.deepEqual(r2.body.output_config, { effort: "low" });
    assert.deepEqual(r2.body.thinking, { type: "enabled" }, "min 只降档，不关思考");
    assert.equal(r2.body.tool_choice, undefined, "思考还开着时不补协议级 tool_choice");
    assert.match(formatSummaryLog(r2.info), /nudge T1 \[thinking: output_config\.effort\]/);
    assert.equal(loadSession(o.sessionsDir, "s_think").state.meta.loweredFold, true, "降档记号落盘，留给下一轮判定");

    // 模拟上游对降档后的请求返回 400（无 recordUsage），客户端用相同消息重试 → 熔断，之后不再改
    const r2retry = sendReq(zcodeBody(55), CTX, o, 2500);
    assert.equal(r2retry.info.nudge, 1, "熔断不影响强制文本追打");
    assert.deepEqual(r2retry.info.thinking, ["fused(400)"]);
    assert.match(formatSummaryLog(r2retry.info), /nudge T1#2 \[thinking: fused\(400\)\]/);
    assert.deepEqual(r2retry.body.output_config, { effort: "max" }, "熔断后思考参数原样");
    const loaded = loadSession(o.sessionsDir, "s_think");
    assert.equal(loaded.state.meta.thinkingUnsupported, true, "熔断标记写进 state.json");
    assert.equal(loaded.state.meta.pendingThinkingChange, undefined, "挂起标记用完即清");
    assert.equal(loaded.state.meta.loweredFold, undefined, "降档记号用完即清");

    const r3 = sendReq(zcodeBody(56), CTX, o, 3000);
    assert.equal(r3.info.nudge, 1);
    assert.deepEqual(r3.info.thinking, []);
    assert.deepEqual(r3.body.output_config, { effort: "max" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端网关：降过思考的那一轮模型只回了正文、没有发工具调用 → 熔断为 keep 并持久化，日志记 fused(no-tool-call)", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir);
    const r2 = reachNudge(o, CTX, 1000);
    assert.deepEqual(r2.info.thinking, ["output_config.effort"]);

    // 上一轮的回复是一段正文（没有 tool_use），用户催了一句
    const r3 = sendReq(followedBy(zcodeBody(55), TEXT_REPLY, USER_GO_ON), CTX, o, 2000);
    assert.equal(r3.info.nudge, 1, "压缩还没做：继续追打");
    assert.deepEqual(r3.info.thinking, ["fused(no-tool-call)"]);
    assert.match(formatSummaryLog(r3.info), /nudge T1#2 \[thinking: fused\(no-tool-call\)\]/);
    assert.deepEqual(r3.body.output_config, { effort: "max" }, "熔断后按客户端自己的档位走");
    assert.deepEqual(r3.body.thinking, { type: "enabled" });
    const loaded = loadSession(o.sessionsDir, "s_think");
    assert.equal(loaded.state.meta.thinkingUnsupported, true);
    assert.equal(loaded.state.meta.loweredFold, undefined);

    // 之后本会话的折叠轮不再降档
    const r4 = sendReq(followedBy(zcodeBody(56), TEXT_REPLY, USER_GO_ON), CTX, o, 3000);
    assert.equal(r4.info.nudge, 1);
    assert.deepEqual(r4.info.thinking, []);
    assert.deepEqual(r4.body.output_config, { effort: "max" });
    assert.doesNotMatch(formatSummaryLog(r4.info), /fused/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端网关：降档那一轮的回复里有真实工具调用（或用户中途打断没有回复）→ 不熔断，下一次折叠轮照常降到最低档", () => {
  // 回复里发了工具调用（哪怕不是 compress）
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir);
    reachNudge(o, CTX, 1000);
    const reply = { role: "assistant", content: [{ type: "tool_use", id: "toolu_9001", name: "Read", input: { file_path: "/src/other.js" } }] };
    const result = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9001", content: toolText(200, "other") }] };
    const r3 = sendReq(followedBy(zcodeBody(55), reply, result), CTX, o, 2000);
    assert.equal(r3.info.nudge, 1);
    assert.deepEqual(r3.info.thinking, ["output_config.effort"], "没有异常：这一次折叠轮照常降档");
    assert.deepEqual(r3.body.output_config, { effort: "low" });
    const meta = loadSession(o.sessionsDir, "s_think").state.meta;
    assert.equal(meta.thinkingUnsupported, undefined);
    assert.equal(meta.loweredFold, true, "这次也降了档：记号留给下一轮");
    assert.doesNotMatch(formatSummaryLog(r3.info), /fused/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 用户中途打断：下一次请求里没有新的 assistant 回复
  const dir2 = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir2);
    reachNudge(o, CTX, 1000);
    const r3 = sendReq(followedBy(zcodeBody(55), USER_GO_ON), CTX, o, 2000);
    assert.equal(r3.info.nudge, 1);
    assert.deepEqual(r3.info.thinking, ["output_config.effort"]);
    assert.equal(loadSession(o.sessionsDir, "s_think").state.meta.thinkingUnsupported, undefined);
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test("端到端网关：compressThinking = keep 不动请求；请求本来就在最低档时没有可降的，日志记 n/a(形状)", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const explicit = optsOf(dir, { acp: { compressThinking: "keep" } });
    const rKeep = reachNudge(explicit, CTX, 1000);
    assert.equal(rKeep.info.nudge, 1);
    assert.deepEqual(rKeep.body.output_config, { effort: "max" });
    assert.deepEqual(rKeep.body.thinking, { type: "enabled" });
    assert.deepEqual(rKeep.info.thinking, []);
    assert.doesNotMatch(formatSummaryLog(rKeep.info), /thinking/);
    assert.equal(loadSession(explicit.sessionsDir, "s_think").state.meta.loweredFold, undefined, "没降档就不留记号");

    const dir2 = tmpDir();
    try {
      resetSessionCaches();
      // 默认 min，而请求本来就在最低档：没有可降的，日志带上请求里的思考参数概况
      const o = optsOf(dir2);
      const make = (turns) => zcodeBody(turns, { effort: "low" });
      assert.ok(sendReq(make(10), CTX, o, 1000));
      feedUsage(CTX, o, 15000, 500);
      assert.ok(sendReq(make(54), CTX, o, 1500));
      feedUsage(CTX, o, 85000, 500);
      const rLow = sendReq(make(55), CTX, o, 2000);
      assert.equal(rLow.info.nudge, 1);
      assert.deepEqual(rLow.body.output_config, { effort: "low" });
      assert.deepEqual(rLow.info.thinking, ["n/a(thinking=enabled effort=low)"]);
      assert.match(formatSummaryLog(rLow.info), /nudge T1 \[thinking: n\/a\(thinking=enabled effort=low\)\]/);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端网关：compressThinking = off 关掉折叠轮的思考后，Anthropic 才允许补协议级 tool_choice 强锁", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir, { acp: { compressThinking: "off", forceToolChoice: "always" } });
    const r = reachNudge(o, CTX, 1000);
    assert.equal(r.info.nudge, 1);
    assert.deepEqual(r.info.thinking, ["thinking", "output_config.effort"]);
    assert.deepEqual(r.body.thinking, { type: "disabled" }, "折叠轮关闭思考");
    assert.equal(r.body.output_config, undefined, "思考关了，档位一并摘掉");
    assert.equal(r.info.forcedToolChoice, true);
    assert.deepEqual(r.body.tool_choice, { type: "tool", name: COMPRESS }, "thinking 关闭后协议级强锁生效");
    assert.match(formatSummaryLog(r.info), /nudge T1 \[tool_choice\] \[thinking: thinking,output_config\.effort\]/);

    // 对照：默认 min 只降档，思考仍开着，协议级强锁不会生效
    const dir2 = tmpDir();
    try {
      resetSessionCaches();
      const rMin = reachNudge(optsOf(dir2, { acp: { forceToolChoice: "always" } }), CTX, 1000);
      assert.equal(rMin.info.nudge, 1);
      assert.deepEqual(rMin.body.thinking, { type: "enabled" });
      assert.equal(rMin.info.forcedToolChoice, false);
      assert.equal(rMin.body.tool_choice, undefined);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
