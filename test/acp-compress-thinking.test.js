// 折叠轮降思考（compressThinking）：配置夹取、四协议请求体改写、网关只在带 nudge 的那一轮生效、400 自动熔断。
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

/** 走到「首次强制 nudge」那一轮：建会话 → 实报 15K 钉参考水位 → 长到实报 85K → 下一次请求触发 nudge */
function reachNudge(o, ctx, now) {
  assert.ok(sendReq(zcodeBody(10), ctx, o, now));
  feedUsage(ctx, o, 15000, 500);
  assert.ok(sendReq(zcodeBody(54), ctx, o, now + 500));
  feedUsage(ctx, o, 85000, 500);
  return sendReq(zcodeBody(55), ctx, o, now + 1000);
}

const CTX = { protocol: "anthropic", agent: "zcode", model: "claude-sonnet-4-6", session: "s_think" };

test("配置：compressThinking 默认 low，只认 low / off / keep，非法值回默认", () => {
  assert.equal(resolveAcpConfig({}).compressThinking, "low");
  for (const v of ["off", "keep"]) assert.equal(resolveAcpConfig({ compressThinking: v }).compressThinking, v);
  for (const v of ["HIGH", "", 3, null, undefined]) {
    assert.equal(resolveAcpConfig({ compressThinking: v }).compressThinking, "low", String(v));
  }
});

test("applyCompressThinking · anthropic：ZCode 的 enabled + output_config.effort 形状降档，已是低档或没有思考参数时不动", () => {
  for (const effort of ZCODE_EFFORT) {
    const body = { max_tokens: 4096, thinking: { type: "enabled" }, output_config: { effort } };
    const changed = applyCompressThinking("anthropic", body, "low");
    assert.deepEqual(body, { max_tokens: 4096, thinking: { type: "enabled" }, output_config: { effort: "low" } }, effort);
    assert.deepEqual(changed, effort === "low" ? [] : ["output_config.effort"], effort);
  }
  // adaptive 思考只有 effort 这一个旋钮：请求没带时补一个
  const adaptive = { thinking: { type: "adaptive" } };
  assert.deepEqual(applyCompressThinking("anthropic", adaptive, "low"), ["output_config.effort"]);
  assert.deepEqual(adaptive, { thinking: { type: "adaptive" }, output_config: { effort: "low" } });
  assert.deepEqual(applyCompressThinking("anthropic", adaptive, "low"), [], "补过一次之后再调不动");

  // 没有思考参数 / 本来就关着 / 模式不是 low、off：请求体逐字节不变
  for (const body of [{ max_tokens: 4096 }, { thinking: { type: "disabled" } }, { thinking: { type: "enabled" }, output_config: { effort: "low" } }]) {
    const before = structuredClone(body);
    assert.deepEqual(applyCompressThinking("anthropic", body, "low"), []);
    assert.deepEqual(body, before);
  }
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
    const changed = applyCompressThinking("anthropic", body, "low");
    assert.equal(body.thinking.budget_tokens, c.want, JSON.stringify(c));
    assert.deepEqual(changed, c.want === c.budget ? [] : ["thinking.budget_tokens"]);
  }
  // 预算与档位同时存在：两个都降
  const both = { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 32000 }, output_config: { effort: "high" } };
  assert.deepEqual(applyCompressThinking("anthropic", both, "low"), ["output_config.effort", "thinking.budget_tokens"]);
  assert.deepEqual(both, { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: LOW_THINKING_BUDGET }, output_config: { effort: "low" } });
});

test("applyCompressThinking · anthropic：off 关闭思考并摘掉档位；只有开关没有档位的模型 low 也退到关闭", () => {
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
  // GLM 式只有开关：low 没有档位可降 → 退到关闭
  for (const mode of ["low", "off"]) {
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
  for (const [mode, want] of [["low", "low"], ["off", "none"]]) {
    const body = { reasoning_effort: "high" };
    assert.deepEqual(applyCompressThinking("chat", body, mode), ["reasoning_effort"], mode);
    assert.equal(body.reasoning_effort, want, mode);
  }
  // chat：OpenRouter 式 reasoning 对象（effort + max_tokens）
  for (const [mode, want] of [["low", { effort: "low", max_tokens: LOW_THINKING_BUDGET }], ["off", { effort: "none", max_tokens: 0 }]]) {
    const body = { reasoning: { effort: "medium", max_tokens: 8000 } };
    applyCompressThinking("chat", body, mode);
    assert.deepEqual(body.reasoning, want, mode);
  }
  // chat：GLM / DeepSeek 式开关，没有档位时 low 也只能关掉；有档位时留着开关只降档
  for (const mode of ["low", "off"]) {
    const bare = { thinking: { type: "enabled" } };
    assert.deepEqual(applyCompressThinking("chat", bare, mode), ["thinking"], mode);
    assert.deepEqual(bare, { thinking: { type: "disabled" } }, mode);
  }
  const both = { thinking: { type: "enabled" }, reasoning_effort: "high" };
  assert.deepEqual(applyCompressThinking("chat", both, "low"), ["reasoning_effort"]);
  assert.deepEqual(both, { thinking: { type: "enabled" }, reasoning_effort: "low" });
  assert.deepEqual(applyCompressThinking("chat", both, "off"), ["reasoning_effort", "thinking"]);
  assert.deepEqual(both, { thinking: { type: "disabled" }, reasoning_effort: "none" });
  // chat：minimal 已经不低于 low，low 不抬它
  const minimal = { reasoning_effort: "minimal" };
  assert.deepEqual(applyCompressThinking("chat", minimal, "low"), []);
  assert.equal(minimal.reasoning_effort, "minimal");

  // responses
  for (const [mode, want] of [["low", { effort: "low", max_output_tokens: LOW_THINKING_BUDGET }], ["off", { effort: "none", max_output_tokens: 0 }]]) {
    const body = { reasoning: { effort: "high", max_output_tokens: 5000 } };
    applyCompressThinking("responses", body, mode);
    assert.deepEqual(body.reasoning, want, mode);
  }

  // google：预算或档位二选一；off 只有档位时降到最低档（Gemini 3 关不掉思考）
  for (const [mode, want] of [["low", LOW_THINKING_BUDGET], ["off", 0]]) {
    const body = { generationConfig: { thinkingConfig: { thinkingBudget: 8000, includeThoughts: true } } };
    assert.deepEqual(applyCompressThinking("google", body, mode), ["generationConfig.thinkingConfig.thinkingBudget"], mode);
    assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingBudget: want, includeThoughts: true }, mode);
  }
  const levelHigh = { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } };
  applyCompressThinking("google", levelHigh, "low");
  assert.equal(levelHigh.generationConfig.thinkingConfig.thinkingLevel, "low");
  const levelOff = { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } };
  applyCompressThinking("google", levelOff, "off");
  assert.equal(levelOff.generationConfig.thinkingConfig.thinkingLevel, "minimal");
  const levelMin = { generationConfig: { thinkingConfig: { thinkingLevel: "minimal" } } };
  assert.deepEqual(applyCompressThinking("google", levelMin, "low"), []);
  assert.equal(levelMin.generationConfig.thinkingConfig.thinkingLevel, "minimal", "low 不把 minimal 抬成 low");

  // 四协议：没有思考参数的请求体不变
  for (const protocol of ["chat", "responses", "google"]) {
    const body = { model: "m", messages: [{ role: "user", content: "hi" }] };
    const before = structuredClone(body);
    for (const mode of ["low", "off"]) assert.deepEqual(applyCompressThinking(protocol, body, mode), [], protocol + mode);
    assert.deepEqual(body, before, protocol);
  }
  assert.deepEqual(applyCompressThinking("anthropic", null, "low"), []);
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

test("端到端网关：只在带 nudge 的那一轮降思考；同 ids 重试自动熔断并持久化，之后本会话不再改", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const o = optsOf(dir);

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
    assert.deepEqual(r2.body.thinking, { type: "enabled" }, "low 只降档，不关思考");
    assert.equal(r2.body.tool_choice, undefined, "思考还开着时不补协议级 tool_choice");
    assert.match(formatSummaryLog(r2.info), /nudge T1 \[thinking: output_config\.effort\]/);

    // 模拟上游对降档后的请求返回 400（无 recordUsage），客户端用相同消息重试 → 熔断，之后不再改
    const r2retry = sendReq(zcodeBody(55), CTX, o, 2500);
    assert.equal(r2retry.info.nudge, 1, "熔断不影响强制文本追打");
    assert.deepEqual(r2retry.info.thinking, []);
    assert.deepEqual(r2retry.body.output_config, { effort: "max" }, "熔断后思考参数原样");
    const loaded = loadSession(o.sessionsDir, "s_think");
    assert.equal(loaded.state.meta.thinkingUnsupported, true, "熔断标记写进 state.json");
    assert.equal(loaded.state.meta.pendingThinkingChange, undefined, "挂起标记用完即清");

    const r3 = sendReq(zcodeBody(56), CTX, o, 3000);
    assert.equal(r3.info.nudge, 1);
    assert.deepEqual(r3.info.thinking, []);
    assert.deepEqual(r3.body.output_config, { effort: "max" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("端到端网关：compressThinking = keep 不动请求；本来就在低档时日志记 n/a(形状)", () => {
  const dir = tmpDir();
  try {
    resetSessionCaches();
    const keep = optsOf(dir, { acp: { compressThinking: "keep" } });
    const rKeep = reachNudge(keep, CTX, 1000);
    assert.equal(rKeep.info.nudge, 1);
    assert.deepEqual(rKeep.body.output_config, { effort: "max" });
    assert.deepEqual(rKeep.info.thinking, []);
    assert.doesNotMatch(formatSummaryLog(rKeep.info), /thinking/);

    const dir2 = tmpDir();
    try {
      resetSessionCaches();
      // 请求本来就在低档：没有可降的，日志带上请求里的思考参数概况
      const low = optsOf(dir2);
      const make = (turns) => zcodeBody(turns, { effort: "low" });
      assert.ok(sendReq(make(10), { ...CTX, session: "s_low" }, low, 1000));
      feedUsage({ ...CTX, session: "s_low" }, low, 15000, 500);
      assert.ok(sendReq(make(54), { ...CTX, session: "s_low" }, low, 1500));
      feedUsage({ ...CTX, session: "s_low" }, low, 85000, 500);
      const rLow = sendReq(make(55), { ...CTX, session: "s_low" }, low, 2000);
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

    // 对照：默认 low 只降档，思考仍开着，协议级强锁不会生效
    const dir2 = tmpDir();
    try {
      resetSessionCaches();
      const rLow = reachNudge(optsOf(dir2, { acp: { forceToolChoice: "always" } }), CTX, 1000);
      assert.equal(rLow.info.nudge, 1);
      assert.deepEqual(rLow.body.thinking, { type: "enabled" });
      assert.equal(rLow.info.forcedToolChoice, false);
      assert.equal(rLow.body.tool_choice, undefined);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
