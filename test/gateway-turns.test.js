// 网关每步明细（turns.jsonl）的端到端测试：主线每个请求追加一条 → 响应把实报 usage 就地补上
// → 侧路辅助请求不记 → 历史重置后从头记 → CCR 折叠记在这一步上 → 明细写不进去不影响请求；
// 外加系统提示文本在四种协议里的取法。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOptions } from "../switchman.options.js";
import { resetSessionCaches } from "../switchman.session.js";
import { resetPublishState } from "../switchman.kernel-publish.js";
import { runSummaryRequest, recordUsage } from "../switchman.gateway.js";
import { parseTurns, resetTurnCaches, systemTextOf, journalTurn, TURNS_FILE, TURNS_VERSION } from "../switchman.turns.js";
import { CENSUS_CATEGORIES } from "../switchman.acp.census.js";
import { render, toolText, PROTOCOLS } from "./fixtures.js";

const PLUGIN_DIR = path.resolve(new URL("..", import.meta.url).pathname);
const T = (n) => "mcp__plugin_switchman_switchman-zcode__" + n;
const NAMES = ["compress", "decompress", "search_context", "acp_status"];
const TOOLS = {
  anthropic: NAMES.map((n) => ({ name: T(n), description: n, input_schema: { type: "object", properties: {} } })),
  chat: NAMES.map((n) => ({ type: "function", function: { name: T(n), description: n, parameters: { type: "object" } } })),
  responses: NAMES.map((n) => ({ type: "function", name: T(n), description: n, parameters: { type: "object" } })),
  gemini: [{ functionDeclarations: NAMES.map((n) => ({ name: T(n), description: n })) }],
};
const USAGE = {
  anthropic: (input, output) => ({ usage: { input_tokens: 100, cache_read_input_tokens: input - 100, cache_creation_input_tokens: 0, output_tokens: output } }),
  chat: (input, output) => ({ usage: { prompt_tokens: input, completion_tokens: output } }),
  responses: (input, output) => ({ usage: { input_tokens: input, output_tokens: output } }),
  gemini: (input, output) => ({ usageMetadata: { promptTokenCount: input, candidatesTokenCount: output } }),
};

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  resetSessionCaches();
  resetPublishState();
  resetTurnCaches();
});
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}
function base(protocol, session) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-turns-"));
  tmpDirs.push(d);
  const o = resolveOptions({ archiveDir: fileIn(d, "archive"), sessionsDir: fileIn(d, "sessions"), kernelDir: fileIn(d, "kernel") });
  return { o, ctx: { agent: "zcode", protocol, model: "zhipu/glm-5.4", session } };
}
function send(ctx, o, protocol, script, tools) {
  const body = render(script, protocol, { body: { tools: tools || TOOLS[protocol] } });
  return runSummaryRequest({ body, ctx, o, protocol, pluginDir: PLUGIN_DIR });
}
function makeScript(turns, size, head = "first user task") {
  const s = [{ user: head }];
  for (let i = 0; i < turns; i++) s.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(size, "t" + i) });
  s.push({ assistant: "all done" });
  return s;
}
function turnsOf(o, session) {
  const file = fileIn(o.sessionsDir, session, TURNS_FILE);
  return fs.existsSync(file) ? parseTurns(fs.readFileSync(file, "utf8")).turns : null;
}

for (const protocol of PROTOCOLS) {
  test(`${protocol}：主线每个请求一条明细，响应回填实报 usage`, () => {
    const { o, ctx } = base(protocol, "s_" + protocol);
    const script = makeScript(3, 600);
    const r1 = send(ctx, o, protocol, script);
    assert.equal(r1.info.generation, "new");
    let turns = turnsOf(o, ctx.session);
    assert.equal(turns.length, 1);
    const t = turns[0];
    assert.equal(t.v, TURNS_VERSION);
    assert.equal(t.seq, 1);
    assert.equal(t.gen, "new");
    assert.equal(t.protocol, protocol);
    assert.equal(t.model, "zhipu/glm-5.4");
    assert.equal(t.limit, r1.info.limit);
    assert.deepEqual(Object.keys(t.est).sort(), CENSUS_CATEGORIES.slice().sort());
    assert.ok(t.est.system > 0, "网关追加的系统说明计入 system");
    assert.ok(t.est.toolResult > 0 && t.estTotal > 0 && t.msgs > 0 && t.view > 0);
    assert.equal(t.usage, null, "响应还没回来：usage 先为 null");
    assert.deepEqual(t.events, [{ t: "start" }]);
    assert.deepEqual(t.blocks, []);
    assert.deepEqual(t.ccr, []);

    assert.equal(recordUsage({ body: USAGE[protocol](80000, 100), ctx, o, protocol }), true);
    assert.deepEqual(turnsOf(o, ctx.session)[0].usage, { input: 80000, output: 100 });

    const r2 = send(ctx, o, protocol, script.concat([{ user: "more" }]));
    assert.equal(r2.info.generation, "continue");
    turns = turnsOf(o, ctx.session);
    assert.equal(turns.length, 2);
    assert.equal(turns[1].seq, 2);
    assert.equal(turns[1].gen, "continue");
    assert.deepEqual(turns[1].events, []);
    assert.equal(turns[0].usage.input, 80000, "续聊不改旧行");
    assert.equal(turns[1].ctx, 80100, "决策水位 = 上一次实报 input + output");
    assert.equal(turns[1].src, "usage");
  });
}

test("侧路辅助请求不追加明细", () => {
  const { o, ctx } = base("anthropic", "s_sidecar");
  const script = makeScript(2, 600);
  send(ctx, o, "anthropic", script);
  // 侧路请求：历史续接主会话，但把全量工具展开（工具数相对基线翻倍且多出 50 个以上）
  const many = TOOLS.anthropic.concat(
    Array.from({ length: 60 }, (_, i) => ({ name: "tool_" + i, description: "x", input_schema: { type: "object", properties: {} } })),
  );
  const r = send(ctx, o, "anthropic", script.concat([{ user: "extract memories" }]), many);
  assert.equal(r.info.generation, "sidecar");
  assert.equal(r.recordUsage, false);
  assert.equal(turnsOf(o, ctx.session).length, 1);
});

test("历史被重置后明细从头记，并留下 reset 事件", () => {
  const { o, ctx } = base("anthropic", "s_reset");
  send(ctx, o, "anthropic", makeScript(2, 600));
  recordUsage({ body: USAGE.anthropic(50000, 50), ctx, o, protocol: "anthropic" });
  const r = send(ctx, o, "anthropic", makeScript(2, 600, "a different conversation"));
  assert.equal(r.info.generation, "reset");
  const turns = turnsOf(o, ctx.session);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].seq, 1);
  assert.deepEqual(turns[0].events, [{ t: "reset" }]);
});

test("摘要模式默认关闭原地 CCR（ccrInSummaries=false），不原地改写历史工具结果", () => {
  const { o, ctx } = base("anthropic", "s_ccr_off");
  const script = makeScript(12, 4000);
  const r = send(ctx, o, "anthropic", script);
  assert.equal(r.info.folded, 0);
  const t = turnsOf(o, ctx.session)[0];
  assert.deepEqual(t.ccr, []);
  assert.deepEqual(t.folds, []);
  assert.equal(t.est.folded, 0);
});

test("显式开启 ccrInSummaries 时，CCR 新折叠的工具结果记在这一步上（ccr），视图里的桩全部列出（folds）", () => {
  const { o: baseO, ctx } = base("anthropic", "s_ccr");
  const o = Object.assign({}, baseO, { ccrInSummaries: true });
  // 工具结果离开新鲜区才折叠：多来几轮，前面的就会被折
  const script = makeScript(12, 4000);
  const r = send(ctx, o, "anthropic", script);
  assert.ok(r.info.folded >= 1);
  const t = turnsOf(o, ctx.session)[0];
  assert.equal(t.ccr.length, r.info.folded, "第一步：生效的折叠都是新折的");
  assert.equal(t.folds.length, r.info.folded);
  assert.ok(t.est.folded > 0);
  for (const f of t.ccr) assert.ok(f.ref && f.orig > 0 && f.what, JSON.stringify(f));
  // 下一请求：旧的桩照旧生效（每个请求都会重新套上），不算这一步新折的
  const r2 = send(ctx, o, "anthropic", script.concat([{ user: "more" }]));
  const t2 = turnsOf(o, ctx.session)[1];
  assert.equal(t2.ccr.length, Math.max(0, r2.info.folded - r.info.folded), JSON.stringify(t2.ccr));
  assert.equal(t2.folds.length, r2.info.folded);
});

test("明细写不进去不影响请求", () => {
  const { o, ctx } = base("anthropic", "s_broken");
  const script = makeScript(1, 600);
  assert.ok(send(ctx, o, "anthropic", script));
  const file = fileIn(o.sessionsDir, ctx.session, TURNS_FILE);
  fs.unlinkSync(file);
  fs.mkdirSync(file); // 用一个同名目录把追加堵死
  const r2 = send(ctx, o, "anthropic", script.concat([{ user: "more" }]));
  assert.ok(r2 && r2.info.generation === "continue", "请求照常处理");
  assert.equal(recordUsage({ body: USAGE.anthropic(50000, 50), ctx, o, protocol: "anthropic" }), true, "usage 照常记账");
  fs.rmdirSync(file);
  const script3 = script.concat([{ user: "more" }, { user: "again" }]);
  assert.ok(send(ctx, o, "anthropic", script3));
  const turns = turnsOf(o, ctx.session);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].seq, 2);
  assert.equal(recordUsage({ body: USAGE.anthropic(60000, 50), ctx, o, protocol: "anthropic" }), true);
  assert.deepEqual(turnsOf(o, ctx.session)[0].usage, { input: 60000, output: 50 });
});

test("systemTextOf：四种协议的系统提示位置", () => {
  assert.equal(systemTextOf("anthropic", { system: "plain" }), "plain");
  assert.equal(systemTextOf("anthropic", { system: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }), "a\n\nb");
  assert.equal(systemTextOf("anthropic", {}), "");
  assert.equal(systemTextOf("responses", { instructions: "ins" }), "ins");
  assert.equal(systemTextOf("gemini", { systemInstruction: { parts: [{ text: "g1" }, { text: "g2" }] } }), "g1\n\ng2");
  assert.equal(systemTextOf("gemini", { system_instruction: { parts: [{ text: "g" }] } }), "g");
  assert.equal(systemTextOf("chat", { messages: [{ role: "system", content: "in messages" }] }), "");
  assert.equal(systemTextOf("anthropic", null), "");
});

test("journalTurn：自己吞掉失败，调 onError", () => {
  const calls = [];
  const out = journalTurn({ dir: "/nonexistent-dir-for-switchman-test", fresh: true, view: [], state: { blocks: [] }, systemText: "s", tools: [], generation: "new", onError: (e) => calls.push(e) });
  assert.equal(out, null);
  assert.equal(calls.length, 1);
});
