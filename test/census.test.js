// 上下文普查的单元测试：类别互斥、合计守恒、摘要块 / 折叠桩 / 元工具 / 注入段各归各位。
import { test } from "node:test";
import assert from "node:assert/strict";
import { censusOf, stubInfoOf, injectedTokensOf, isMetaToolName, CENSUS_CATEGORIES } from "../switchman.acp.census.js";
import { openSession, resolveAcpConfig } from "../switchman.acp.index.js";
import { estimateTokens, estimateValue } from "../switchman.tokens.js";
import { renderStub } from "../switchman.stub.js";
import { countMessageTokens } from "../switchman.acp.message.js";
import { toolText } from "./fixtures.js";

const T = (n) => "mcp__plugin_switchman_switchman-zcode__" + n;
const config = resolveAcpConfig({});
const SYSTEM = "You are a helpful assistant. Answer in the user's language.";
const TOOLS = [
  { name: "Bash", description: "Run a shell command", input_schema: { type: "object", properties: { command: { type: "string" } } } },
  { name: T("compress"), description: "Compress consumed context", input_schema: { type: "object", properties: { content: { type: "string" } } } },
];

/** 一段带工具调用、元工具调用、CCR 桩与注入段的对话（anthropic 协议转成核心消息后的形态） */
function conversation() {
  const big = toolText(6000, "out") + "\n";
  const stub = renderStub({ what: "tool result Bash", tokens: 6438, ref: "ab12cd34", text: big, archive: "~/.config/magpie/switchman/archive/ab/ab12cd34.txt", head: 3, tail: 2 });
  const messages = [
    { id: "u1", role: "user", contentType: "text", text: "first task" },
    { id: "a1", role: "assistant", contentType: "tool-call", toolName: "Bash", toolCallId: "c1", input: { command: "ls -la" }, text: JSON.stringify({ command: "ls -la" }) },
    { id: "r1", role: "user", contentType: "tool-result", toolCallId: "c1", toolName: "Bash", text: "ok\n<system-reminder>Keep your replies short.</system-reminder>" },
    { id: "a2", role: "assistant", contentType: "text", text: "done" },
    { id: "u2", role: "user", contentType: "text", text: "now fold the earlier part" },
    { id: "a3", role: "assistant", contentType: "tool-call", toolName: T("acp_status"), toolCallId: "c2", input: {}, text: "{}" },
    { id: "r2", role: "user", contentType: "tool-result", toolCallId: "c2", toolName: T("acp_status"), text: "ACP Status: 10K/500K tok" },
    { id: "a4", role: "assistant", contentType: "tool-call", toolName: "Bash", toolCallId: "c3", input: { command: "cat big.txt" }, text: JSON.stringify({ command: "cat big.txt" }) },
    { id: "r3", role: "user", contentType: "tool-result", toolCallId: "c3", toolName: "Bash", text: stub.text },
    { id: "a5", role: "assistant", contentType: "text", text: "final answer " + toolText(400, "ans") },
  ];
  return { messages, stubText: stub.text };
}

/** 走一遍真实的 ref 分配，再压一个覆盖 a2..u2 的摘要块进状态，重新打开得到带摘要单元的视图 */
function openWithBlock() {
  const { messages } = conversation();
  const probe = openSession({ messages, config, compressToolName: T("compress") });
  const ref = (id) => probe.state.messageRefs.byRaw[id];
  assert.equal(ref("a1"), "m00001", "固定首条用户消息不占编号，a1 应是第一个 ref");
  const covered = ["a2", "u2"];
  probe.state.blocks.push({
    blockId: "b1",
    startRef: ref("a2"),
    endRef: ref("u2"),
    summary: "## Summary\nthe user asked to list files and we did",
    topic: "listing files",
    tier: 1,
    directMessageIds: covered.slice(),
    directBlockIds: [],
    effectiveMessageIds: covered.slice(),
    compressedTokens: 1234,
    summaryTokens: 40,
    active: true,
    callKey: null,
    createdAt: 1,
  });
  const session = openSession({ state: probe.state, messages, config, compressToolName: T("compress") });
  return { session, ref, covered };
}

test("isMetaToolName：按 __ 后的基础名认四个元工具", () => {
  assert.equal(isMetaToolName(T("compress")), true);
  assert.equal(isMetaToolName("decompress"), true);
  assert.equal(isMetaToolName("search_context"), true);
  assert.equal(isMetaToolName("acp_status"), true);
  assert.equal(isMetaToolName("Bash"), false);
  assert.equal(isMetaToolName(""), false);
  assert.equal(isMetaToolName(undefined), false);
});

test("stubInfoOf：从桩首行读出原文 token 与行数；不是桩返回 null", () => {
  const text = renderStub({ what: "tool result Bash", tokens: 6438, ref: "ab12cd34", text: "a\nb\nc\nd\ne", cmd: "ls -la" }).text;
  const info = stubInfoOf(text);
  assert.deepEqual(info, { what: "tool result Bash", orig: 6438, lines: 5, ref: "ab12cd34" });
  assert.equal(stubInfoOf("plain tool output"), null);
  assert.equal(stubInfoOf(""), null);
  assert.equal(stubInfoOf(undefined), null);
  // 原文 token 数缺失（旧桩）时不瞎报
  const noTok = "[switchman folded · tool result Read · 3 lines · ref ab12cd34]\nbody";
  assert.deepEqual(stubInfoOf(noTok), { what: "tool result Read", orig: null, lines: 3, ref: "ab12cd34" });
});

test("injectedTokensOf：只量 <system-reminder> 段", () => {
  const reminder = "<system-reminder>Keep your replies short.</system-reminder>";
  assert.equal(injectedTokensOf("before " + reminder + " after", "tool"), estimateTokens(reminder, "tool"));
  assert.equal(injectedTokensOf(reminder + " x " + reminder, "text"), 2 * estimateTokens(reminder, "text"));
  assert.equal(injectedTokensOf("no reminders here", "text"), 0);
  assert.equal(injectedTokensOf(undefined, "text"), 0);
  // 没闭合的 reminder 量到文本末尾
  const open = "<system-reminder>unclosed tail";
  assert.equal(injectedTokensOf("head " + open, "text"), estimateTokens(open, "text"));
});

test("censusOf：空输入给出全零的各类计数", () => {
  const c = censusOf({});
  assert.deepEqual(c.items, []);
  assert.equal(c.total, 0);
  assert.equal(c.messageTokens, 0);
  for (const cat of CENSUS_CATEGORIES) {
    assert.equal(c.totals[cat], 0, cat);
    assert.equal(c.counts[cat], 0, cat);
  }
  assert.deepEqual(c.overlays, { injected: 0, metaTools: 0 });
});

test("censusOf：类别互斥、合计守恒，摘要块 / 折叠桩 / 元工具 / 注入段各归各位", () => {
  const { session, ref, covered } = openWithBlock();
  const census = censusOf({ view: session.view, state: session.state, systemText: SYSTEM, tools: TOOLS });
  const { items, totals, counts, overlays } = census;

  // 与视图等长等序，id 一一对应
  assert.equal(items.length, session.view.length);
  for (let i = 0; i < items.length; i++) assert.equal(items[i].id, session.view[i].id);
  for (const it of items) assert.ok(CENSUS_CATEGORIES.includes(it.cat), "未知类别 " + it.cat);

  // 被块覆盖的消息不再单独出现，取而代之的是一个摘要单元
  for (const id of covered) assert.equal(items.some((it) => it.id === id), false, id + " 应被摘要块覆盖");
  const summary = items.filter((it) => it.cat === "summary");
  assert.equal(summary.length, 1);
  assert.equal(summary[0].blockId, "b1");
  assert.equal(summary[0].ref, ref("a2"));
  assert.equal(summary[0].to, ref("u2"));
  assert.equal(summary[0].orig, 1234);
  assert.equal(summary[0].n, 2);
  assert.equal(summary[0].tier, 1);
  assert.equal(summary[0].tokens, countMessageTokens(session.view.find((v) => v.synthetic === "summary")));

  // 元工具的调用与结果都记到 meta；普通工具调用量的是发出去的参数
  const byId = new Map(items.map((it) => [it.id, it]));
  assert.equal(byId.get("a3").cat, "meta");
  assert.equal(byId.get("r2").cat, "meta");
  assert.equal(byId.get("a1").cat, "toolCall");
  assert.equal(byId.get("a1").tool, "Bash");
  assert.equal(byId.get("a1").tokens, estimateTokens(JSON.stringify({ command: "ls -la" }), "text"));
  assert.equal(byId.get("a1").ref, ref("a1"));

  // CCR 桩归到 folded 并带原文 token；普通工具结果归到 toolResult
  assert.equal(byId.get("r3").cat, "folded");
  assert.equal(byId.get("r3").orig, 6438);
  assert.equal(byId.get("r3").what, "tool result Bash");
  assert.equal(byId.get("r1").cat, "toolResult");

  // 注入段：记在所在条目上，也汇总到 overlays
  const reminder = "<system-reminder>Keep your replies short.</system-reminder>";
  assert.equal(byId.get("r1").inj, estimateTokens(reminder, "tool"));
  assert.equal(overlays.injected, estimateTokens(reminder, "tool"));

  // 用户 / 助手 / 推理
  assert.equal(byId.get("u1").cat, "user");
  assert.equal(byId.get("a5").cat, "assistant");
  assert.equal(counts.summary, 1);
  assert.equal(counts.meta, 2);
  assert.equal(counts.folded, 1);

  // 系统提示与工具声明按请求级入参计
  assert.equal(totals.system, estimateTokens(SYSTEM, "text"));
  assert.equal(totals.tools, Math.round(estimateValue(TOOLS, "tool")));
  assert.equal(overlays.metaTools, Math.round(estimateValue([TOOLS[1]], "tool")));

  // 守恒：各类之和 = 总量；条目之和 = 消息部分
  let sum = totals.system + totals.tools;
  for (const cat of CENSUS_CATEGORIES.slice(2)) sum += totals[cat];
  assert.equal(census.total, sum);
  assert.equal(census.messageTokens, census.total - totals.system - totals.tools);
  let itemSum = 0;
  for (const it of items) itemSum += it.tokens;
  assert.equal(itemSum, census.messageTokens);
  let counted = 0;
  for (const cat of CENSUS_CATEGORIES) counted += counts[cat];
  assert.equal(counted, items.length);
});

test("censusOf：没有状态时 ref 为 null 但不报错；工具结果缺工具名时靠 toolCallId 认元工具", () => {
  const view = [
    { id: "a", role: "assistant", contentType: "tool-call", toolName: T("compress"), toolCallId: "c", text: "{}" },
    { id: "r", role: "user", contentType: "tool-result", toolCallId: "c", text: "ok" },
    { id: "t", role: "user", contentType: "tool-result", toolCallId: "x", text: "other" },
  ];
  const c = censusOf({ view });
  assert.deepEqual(c.items.map((it) => it.cat), ["meta", "meta", "toolResult"]);
  assert.ok(c.items.every((it) => it.ref === null));
  // 结果先于调用出现（不应发生）且没有工具名：不误判成元工具
  const reversed = censusOf({ view: [view[1], view[0]] });
  assert.deepEqual(reversed.items.map((it) => it.cat), ["toolResult", "meta"]);
});

test("censusOf：nudge 与 system 角色的消息、换成短指针的 compress 调用", () => {
  const nudge = "nudge: context is at 80%";
  const retired = "[switchman: retired compress call] — summary kept in block b1.";
  const view = [
    { id: "s", role: "system", contentType: "text", text: "chat protocol system prompt" },
    { id: "n", role: "user", contentType: "text", text: "", synthetic: "nudge" },
    { id: "c", role: "assistant", contentType: "tool-call", toolName: T("compress"), toolCallId: "c1", text: JSON.stringify({ content: "m00001–m00044 the long original summary\n" + toolText(300, "orig") }), inputOverride: { content: retired } },
    { id: "o", role: "user", contentType: "opaque", text: "", opaque: "image" },
  ];
  const c = censusOf({ view, systemText: SYSTEM });
  assert.deepEqual(c.items.map((it) => it.cat), ["system", "nudge", "meta", "other"]);
  assert.equal(c.totals.nudge, 0, "不传 nudgeText 时 nudge 为 0");
  assert.equal(c.totals.system, countMessageTokens(view[0]) + estimateTokens(SYSTEM, "text"));
  // 换成短指针的调用：量的是指针，不是原摘要
  assert.equal(c.items[2].tokens, estimateTokens(JSON.stringify(view[2].inputOverride), "text"));
  assert.ok(c.items[2].tokens < estimateTokens(view[2].text, "text"));
  // 传了 nudgeText 才计 nudge
  const withNudge = censusOf({ view, systemText: SYSTEM, nudgeText: nudge });
  assert.equal(withNudge.totals.nudge, estimateTokens(nudge, "text"));
  assert.equal(withNudge.total, c.total + estimateTokens(nudge, "text"));
});

test("censusOf：全是元工具时 metaTools 叠加量等于工具声明总量", () => {
  const tools = TOOLS.slice(1);
  const c = censusOf({ view: [], tools });
  assert.equal(c.totals.tools, Math.round(estimateValue(tools, "tool")));
  assert.equal(c.overlays.metaTools, c.totals.tools);
  assert.equal(c.total, c.totals.tools);
});

test("censusOf：工具声明按四种协议的形状认元工具", () => {
  // chat：{ type: "function", function: { name } }
  const chat = [{ type: "function", function: { name: T("compress"), parameters: { type: "object" } } }, { type: "function", function: { name: "Bash", parameters: { type: "object" } } }];
  const c = censusOf({ view: [], tools: chat });
  assert.equal(c.overlays.metaTools, Math.round(estimateValue([chat[0]], "tool")));
  assert.ok(c.overlays.metaTools < c.totals.tools);
  // gemini：声明捆在 functionDeclarations 里，含元工具就整条计入
  const gemini = [{ functionDeclarations: [{ name: "Read" }, { name: "decompress" }] }, { functionDeclarations: [{ name: "Write" }] }];
  const g = censusOf({ view: [], tools: gemini });
  assert.equal(g.overlays.metaTools, Math.round(estimateValue([gemini[0]], "tool")));
  // anthropic：{ name }
  const a = censusOf({ view: [], tools: TOOLS });
  assert.equal(a.overlays.metaTools, Math.round(estimateValue([TOOLS[1]], "tool")));
});
