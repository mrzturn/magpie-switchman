// 摘要压缩 × 四个协议（三）：拼装规则——合成内容什么时候并入相邻消息、什么时候另起一条，
// 折叠造成的同角色相邻怎么处理，以及各协议自己的硬性顺序要求。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn } from "../switchman.acp.index.js";
import { toCore, applyViewOf } from "../switchman.acp.protocols.js";
import { render, texts, PROTOCOLS } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

const LIMIT = 500000;
const COMPRESS = "mcp__plugin_switchman_switchman-zcode__compress";
const CONFIG = resolveAcpConfig({});
const TAG = '<acp tokens="';

/** 跑一遍 processTurn（不发 nudge）再把视图写回。drop 给出时把正文是这些文字的核心消息从视图里拿掉，用来摆出各种「被折掉」的形态 */
function rewrite(protocol, body, extra, drop, config) {
  const { cores, slots } = toCore(protocol, body);
  const r = processTurn({ messages: cores, state: initialAcpState(), config: config || CONFIG, limit: LIMIT, tokenCount: 1000, tokenCountSource: "usage", compressToolName: COMPRESS, injectNudge: false });
  const view = drop ? r.view.filter((v) => v.synthetic !== undefined || !drop.includes(cores[v.src].text)) : r.view;
  return applyViewOf(protocol, body, cores, slots, view, extra || {});
}

/** 各协议里 user 一侧的消息（不含 Chat 的 tool） */
const userSide = {
  anthropic: (b) => b.messages.filter((m) => m.role === "user"),
  chat: (b) => b.messages.filter((m) => m.role === "user"),
  responses: (b) => b.input.filter((it) => it.type === "message" && it.role === "user"),
  gemini: (b) => b.contents.filter((c) => c.role === "user"),
};

// 对话停在工具结果上：两条独立的工具往返
const TAIL = [
  { user: "q" },
  { tool: "Bash", input: { command: "ls" }, result: "result of ls" },
  { tool: "Bash", input: { command: "pwd" }, result: "result of pwd" },
];

test("对话停在工具结果上时追加 nudge：工具结果一个字节不动，nudge 落在各协议允许的位置", () => {
  for (const protocol of PROTOCOLS) {
    const body = render(TAIL, protocol);
    const plain = rewrite(protocol, body);
    const out = rewrite(protocol, body, { nudgeText: "NUDGE" });
    assertStillValid(out, protocol, body, protocol);
    const all = texts(out, protocol);
    assert.equal(all.filter((t) => t === "NUDGE").length, 1, protocol + ": nudge 恰好一段");
    for (const t of all) if (t.includes("result of")) assert.equal(t.includes("NUDGE"), false, protocol + ": nudge 不能混进工具结果");
    // 把 nudge 摘掉之后，其余部分与不带 nudge 的写回完全相同
    if (protocol === "anthropic") {
      const last = out.messages.at(-1);
      assert.equal(last.content[0].type, "tool_result", "Anthropic：tool_result 排在最前");
      assert.deepEqual(last.content.at(-1), { type: "text", text: "NUDGE" });
      assert.deepEqual(out.messages.slice(0, -1).concat([{ ...last, content: last.content.slice(0, -1) }]), plain.messages);
    } else if (protocol === "chat") {
      // Chat 允许 tool 后面直接跟一条独立的 user：nudge 另起一条，绝不并进 role: "tool"
      assert.deepEqual(out.messages.at(-1), { role: "user", content: [{ type: "text", text: "NUDGE" }] });
      assert.deepEqual(out.messages.slice(0, -1), plain.messages);
      assert.deepEqual(plain.messages.filter((m) => m.role === "tool").map((m) => m.content), plain.messages.filter((m) => m.role === "tool").map((m) => m.content));
    } else if (protocol === "responses") {
      // Responses 是平坦列表：nudge 是独立的 message 条目，function_call_output 原样
      assert.deepEqual(out.input.at(-1), { type: "message", role: "user", content: [{ type: "input_text", text: "NUDGE" }] });
      assert.deepEqual(out.input.slice(0, -1), plain.input);
      assert.equal(out.input.at(-2).type, "function_call_output");
      assert.equal(out.input.at(-2).call_id, "call_002");
    } else {
      // Gemini：纯文本排在 functionResponse 之前（bili #3159）
      const last = out.contents.at(-1);
      assert.deepEqual(last.parts, [{ text: "NUDGE" }].concat(plain.contents.at(-1).parts));
      assert.deepEqual(out.contents.slice(0, -1), plain.contents.slice(0, -1));
    }
  }
});

const BETWEEN = [{ user: "q" }, { assistant: "answer one" }, { user: "middle" }, { assistant: "answer two" }];
const at = (all, s) => all.findIndex((t) => t.includes(s));

test("中间的 user 被折掉、两条 assistant 挨在一起：要求交替的协议补一条最短的 user，Responses 不补", () => {
  for (const protocol of PROTOCOLS) {
    const body = render(BETWEEN, protocol);
    const out = rewrite(protocol, body, {}, ["middle"]); // 折掉中间那条 user
    assertStillValid(out, protocol, body, protocol);
    const all = texts(out, protocol);
    assert.equal(all.includes("[…]"), protocol !== "responses", protocol);
    if (protocol !== "responses") assert.ok(at(all, "[…]") > at(all, "answer one") && at(all, "[…]") < at(all, "answer two"), protocol + ": 补的那条要夹在中间");
    assert.equal(all.some((t) => t.includes("middle")), false, protocol);
  }
});

test("两条原本不相邻的 user 挨在一起（中间的 assistant 被折掉）：要求交替的协议并成一条，Responses 各自独立", () => {
  for (const protocol of PROTOCOLS) {
    const body = render(BETWEEN, protocol);
    const out = rewrite(protocol, body, {}, ["answer one", "answer two"]); // 只留 q 与 middle
    assertStillValid(out, protocol, body, protocol);
    assert.equal(userSide[protocol](out).length, protocol === "responses" ? 2 : 1, protocol);
    const all = texts(out, protocol);
    assert.ok(all.some((t) => t.startsWith("q")) && all.some((t) => t.includes("middle")), protocol);
  }
});

test("客户端原本就相邻的两条 user 原样保留；nudge 只并进后一条", () => {
  for (const protocol of PROTOCOLS) {
    const body = render([TAIL[0], TAIL[1], { user: "after" }], protocol);
    const plain = rewrite(protocol, body);
    const out = rewrite(protocol, body, { nudgeText: "NUDGE" });
    const side = userSide[protocol](out);
    const plainSide = userSide[protocol](plain);
    // Anthropic / Gemini：[q] [工具结果] [after + nudge]；Chat / Responses 里工具结果不算 user：[q] [after + nudge]
    assert.equal(side.length, protocol === "chat" || protocol === "responses" ? 2 : 3, protocol);
    assert.deepEqual(side.slice(0, -1), plainSide.slice(0, -1), protocol + ": 前面的 user 消息不受影响");
    assert.equal(texts(out, protocol).at(-1), "NUDGE", protocol);
  }
});

test("Responses：字符串形态的工具结果与 input 里的裸字符串也带标签；工具调用条目从不被改写", () => {
  const body = render([TAIL[0], TAIL[1], { user: "after" }], "responses");
  body.input[2].output = "plain string output";
  body.input.splice(1, 0, "bare string");
  const before = JSON.stringify(body);
  const out = rewrite("responses", body, { nudgeText: "NUDGE" });
  assert.equal(JSON.stringify(body), before, "不改动传入的请求体");
  assert.ok(out.input[1].startsWith(TAG) && out.input[1].endsWith("bare string"), "裸字符串");
  assert.ok(out.input[3].output.startsWith(TAG) && out.input[3].output.endsWith("plain string output"), "字符串 output");
  assert.equal(out.input[2].arguments, body.input[2].arguments);
  assert.equal(out.input[2].output, undefined);
  assert.deepEqual(out.input.at(-1).content.at(-1), { type: "input_text", text: "NUDGE" });
});

test("Gemini：目标是 Claude 时不把纯文本提到 functionResponse 前面（bili #5390）；snake_case 字段同样认得", () => {
  const body = render(TAIL, "gemini");
  body.model = "claude-sonnet-4-5";
  const claude = rewrite("gemini", body, { nudgeText: "NUDGE" });
  assert.deepEqual(claude.contents.at(-1).parts.at(-1), { text: "NUDGE" });
  assert.equal(claude.contents.at(-1).parts[0].functionResponse !== undefined, true);
  // snake_case：function_call / function_response
  const snake = render(TAIL, "gemini");
  delete snake.model;
  for (const c of snake.contents) {
    c.parts = c.parts.map((p) => (p.functionCall ? { function_call: p.functionCall } : { function_response: p.functionResponse }));
  }
  const before = JSON.stringify(snake);
  const out = rewrite("gemini", snake, { nudgeText: "NUDGE" });
  assert.equal(JSON.stringify(snake), before);
  assert.ok(out.contents[2].parts[0].function_response.response.output.startsWith(TAG));
  assert.deepEqual(out.contents.at(-1).parts[0], { text: "NUDGE" });
});

test("Anthropic：工具结果是文本块数组时保持数组形态，标签写进第一个文本块；不加标签就逐字节不变", () => {
  const body = render(TAIL, "anthropic");
  const blocks = [{ type: "text", text: "line one" }, { type: "text", text: "line two", cache_control: { type: "ephemeral" } }];
  body.messages[2].content[0].content = blocks; // 第一条工具结果（ls）
  const before = JSON.stringify(body);
  const out = rewrite("anthropic", body);
  const result = out.messages[2].content[0];
  assert.equal(Array.isArray(result.content), true);
  assert.deepEqual(result.content[1], blocks[1], "其余文本块（含 cache_control）原样保留");
  assert.ok(result.content[0].text.startsWith(TAG) && result.content[0].text.endsWith("line one"));
  const flat = rewrite("anthropic", body, {}, undefined, resolveAcpConfig({ injectRefs: false }));
  assert.deepEqual(flat.messages, body.messages);
  assert.equal(JSON.stringify(body), before);
});

test("Chat：不产生核心消息的消息（content 为 null 又没有 tool_calls 的 assistant）与旧式 function 消息原样放行", () => {
  const body = render([TAIL[0], TAIL[1], { user: "after" }], "chat");
  const hollow = { role: "assistant", content: null };
  const legacy = [
    { role: "assistant", function_call: { name: "old", arguments: "{}" } },
    { role: "function", name: "old", content: "legacy output" },
  ];
  body.messages.splice(2, 0, hollow, ...legacy); // 插在首条用户消息之后
  const out = rewrite("chat", body, { nudgeText: "NUDGE" });
  assert.deepEqual(out.messages.slice(2, 5), [hollow, ...legacy]);
  assert.equal(out.messages.filter((m) => m.role === "tool").length, 1);
  assert.equal(out.messages.filter((m) => m.role === "tool")[0].content.startsWith(TAG), true);
  assert.equal(texts(out, "chat").at(-1), "NUDGE");
});
