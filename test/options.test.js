import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, BUILTIN_WINDOWS, PROTOCOLS, resolveOptions, contextWindowFor } from "../switchman.options.js";

test("resolveOptions：没有配置时逐项等于默认值", () => {
  assert.deepEqual(resolveOptions(undefined), resolveOptions({}));
  const o = resolveOptions({});
  for (const k in DEFAULTS) {
    if (k === "agents" || k === "protocols") assert.deepEqual(o[k], DEFAULTS[k], k);
    else if (k === "modelWindows" || k === "acp") assert.deepEqual(o[k], {}, k);
    else assert.equal(o[k], DEFAULTS[k], k);
  }
});

test("resolveOptions：摘要压缩相关的选项容错", () => {
  // acp 不是对象就当没配；是对象就原样透传给内核
  assert.deepEqual(resolveOptions({ acp: "nope" }).acp, {});
  assert.deepEqual(resolveOptions({ acp: [1] }).acp, {});
  assert.deepEqual(resolveOptions({ acp: { growthFloor: 30000 } }).acp, { growthFloor: 30000 });
  assert.equal(resolveOptions({ summaries: "yes" }).summaries, true);
  assert.equal(resolveOptions({ summaries: false }).summaries, false);
  // 空串是「与归档目录并列」的合法默认值，不会被改成别的
  assert.equal(resolveOptions({ sessionsDir: "" }).sessionsDir, "");
  assert.equal(resolveOptions({ sessionsDir: 42 }).sessionsDir, DEFAULTS.sessionsDir);
  assert.equal(resolveOptions({ sessionMaxAgeDays: -3 }).sessionMaxAgeDays, 0);
  assert.equal(resolveOptions({ sessionMaxAgeDays: "9" }).sessionMaxAgeDays, 9);
});

test("resolveOptions：每一项都容错——类型不对、越界、未知枚举都退回默认或夹到边界", () => {
  const o = resolveOptions({
    mode: "yolo",
    contextWindow: "abc",
    defaultContextWindow: -5,
    budgetRatio: "2",
    hugeToolTokens: 0,
    minFoldTokens: "1500",
    keepRecentMessages: null,
    foldToolArgs: "maybe",
    archive: "yes",
    archiveMaxAgeDays: 99999,
    agents: 42,
    protocols: "not-a-protocol",
    log: true,
    gatewayTimeoutMs: 10,
    modelWindows: { ok: 1000, tiny: 10, bad: "x" },
  });
  assert.equal(o.mode, DEFAULTS.mode);
  assert.equal(o.contextWindow, DEFAULTS.contextWindow);
  assert.equal(o.defaultContextWindow, 1000);
  // 越界的数值夹到边界（而不是拒绝）
  assert.equal(o.budgetRatio, 0.95);
  assert.equal(o.hugeToolTokens, 200);
  assert.equal(o.minFoldTokens, 1500);
  assert.equal(o.keepRecentMessages, DEFAULTS.keepRecentMessages);
  assert.equal(o.foldToolArgs, DEFAULTS.foldToolArgs);
  assert.equal(o.archive, DEFAULTS.archive);
  assert.equal(o.archiveMaxAgeDays, 3650);
  assert.deepEqual(o.agents, []);
  assert.deepEqual(o.protocols, DEFAULTS.protocols);
  assert.equal(o.log, DEFAULTS.log);
  assert.equal(o.gatewayTimeoutMs, 100);
  assert.deepEqual(o.modelWindows, { ok: 1000 });
  // 数组形式的原始输入（不是对象）也不能让它抛错
  assert.deepEqual(resolveOptions([]).agents, []);
  assert.deepEqual(resolveOptions("junk").protocols, DEFAULTS.protocols);
});

test("resolveOptions：agents 与 protocols 接受逗号串或数组，并归一大小写与别名", () => {
  const o = resolveOptions({ agents: "ZCode, Claude-Code", protocols: ["OpenAI", "chat-completions", "google", "ANTHROPIC"] });
  assert.deepEqual(o.agents, ["zcode", "claude-code"]);
  assert.deepEqual(o.protocols, ["chat", "chat", "gemini", "anthropic"]);
  // 全部无效时回到默认的四协议
  assert.deepEqual(resolveOptions({ protocols: "nope" }).protocols, DEFAULTS.protocols);
  assert.deepEqual(PROTOCOLS, ["anthropic", "chat", "responses", "gemini"]);
});

test("contextWindowFor：显式 contextWindow 最优先，其次用户覆盖，再次内置表，最后默认值", () => {
  const o = resolveOptions({ contextWindow: 123456, modelWindows: { "my-model": 300000 } });
  assert.equal(contextWindowFor("anything", o), 123456);
  assert.equal(contextWindowFor("my-model", resolveOptions({ modelWindows: { "my-model": 300000 } })), 300000);
  assert.equal(contextWindowFor("unknown-model", resolveOptions({})), DEFAULTS.defaultContextWindow);
  // 内置表：通道特例排在通用规则前面
  assert.equal(contextWindowFor("zcode/GLM-5.4-Trial", resolveOptions({})), 500000);
  assert.equal(contextWindowFor("zhipu/glm-4.5", resolveOptions({})), 131072);
  assert.equal(contextWindowFor("zhipu/glm-5", resolveOptions({})), 200000);
  assert.equal(contextWindowFor("trae-cn/glm-5.1", resolveOptions({})), 116000);
  assert.equal(contextWindowFor("claude-haiku-5.5", resolveOptions({})), 100000);
  assert.equal(contextWindowFor("claude-sonnet-4-5", resolveOptions({})), 200000);
  assert.equal(contextWindowFor("deepseek/deepseek-v4-pro", resolveOptions({})), 1000000);
  assert.equal(contextWindowFor("deepseek/deepseek-chat", resolveOptions({})), 128000);
  assert.equal(contextWindowFor("gemini-3.8-flash", resolveOptions({})), 1000000);
  assert.equal(contextWindowFor("gpt-4o", resolveOptions({})), 128000);
  assert.equal(contextWindowFor("gpt-5.6-luna", resolveOptions({})), 272000);
  assert.equal(contextWindowFor("kimi-k2.6", resolveOptions({})), 256000);
  // 带 [1m] 后缀的长上下文变体
  assert.equal(contextWindowFor("claude-sonnet-4-5[1m]", resolveOptions({})), 1000000);
  // 模型名大小写不敏感；没有模型名也不抛错
  assert.equal(contextWindowFor("Zhipu/GLM-4.6", resolveOptions({})), 200000);
  assert.equal(contextWindowFor(undefined, resolveOptions({})), DEFAULTS.defaultContextWindow);
});

test("contextWindowFor：用户覆盖支持关键字与 /正则/ 两种写法，按书写顺序首个命中", () => {
  const o = resolveOptions({ modelWindows: { "^qwen": 1000000, "/^local-/i": 8000, "claude": 111111 } });
  assert.equal(contextWindowFor("local-7b", o), 8000);
  assert.equal(contextWindowFor("my-claude-fork", o), 111111);
  // 非法正则只是不命中，不抛错
  const bad = resolveOptions({ modelWindows: { "/([unclosed/": 5000, "fallback": 7000 } });
  assert.equal(contextWindowFor("fallback", bad), 7000);
  assert.equal(contextWindowFor("x", bad), DEFAULTS.defaultContextWindow);
});

test("内置窗口表：同族模型取保守值，特例规则排在通用规则之前", () => {
  const keys = BUILTIN_WINDOWS.map((r) => r[0]);
  assert.ok(keys.indexOf("trae-cn/glm") < keys.indexOf("glm-5"));
  assert.ok(keys.indexOf("claude-haiku-5.5") < keys.indexOf("claude"));
  assert.ok(keys.indexOf("glm-4.5") < keys.indexOf("glm-4"));
  for (const [, win] of BUILTIN_WINDOWS) assert.ok(win >= 8000 && win <= 100000000);
});

test("内置窗口表：o3 / o4 用正则匹配，不会被名字里恰好含这两个字符的模型误命中", () => {
  const o = resolveOptions({ defaultContextWindow: 111000 });
  assert.equal(contextWindowFor("o3-mini", o), 200000);
  assert.equal(contextWindowFor("openai/o3", o), 200000);
  assert.equal(contextWindowFor("o4-mini-high", o), 200000);
  assert.equal(contextWindowFor("nano3-pro", o), 111000);
  assert.equal(contextWindowFor("some-o3d", o), 111000);
});

test("archiveDir：空串、空白或不是字符串时回到默认值（空串会让归档落成相对路径）", () => {
  assert.equal(resolveOptions({ archiveDir: "" }).archiveDir, DEFAULTS.archiveDir);
  assert.equal(resolveOptions({ archiveDir: "   " }).archiveDir, DEFAULTS.archiveDir);
  assert.equal(resolveOptions({ archiveDir: 123 }).archiveDir, DEFAULTS.archiveDir);
  assert.equal(resolveOptions({ archiveDir: "/data/sw" }).archiveDir, "/data/sw");
});
