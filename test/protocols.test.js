// 四种协议的扫描与写回：同一组结构不变量在四种协议上各跑一遍，再各自测边界形态。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveOptions } from "../switchman.options.js";
import { planRequest } from "../switchman.plan.js";
import { applyPlan } from "../switchman.kernel.js";
import { detectProtocol, pickAdapter, maxOutputTokensOf } from "../switchman.proto.js";
import { isStub } from "../switchman.stub.js";
import { render, toolText, cjkText, typicalScript, shape, texts, PROTOCOLS } from "./fixtures.js";

const MODEL = "test/model";
const OPTS = { keepRecentTokens: 3000 };

function run(script, protocol, opts, extra) {
  const body = render(script, protocol, extra);
  const before = JSON.parse(JSON.stringify(body));
  const plan = planRequest(body, protocol, MODEL, resolveOptions(Object.assign({}, opts)));
  return { body, before, plan };
}

/** 折叠必须满足的结构不变量（四协议通用） */
function assertInvariants(protocol, body, before, plan) {
  const tag = protocol + "：";
  assert.ok(plan.applied.length > 0, tag + "这条对话应产生折叠");
  applyPlan(plan);
  assert.deepEqual(shape(body, protocol), shape(before, protocol), tag + "结构签名（角色、块类型与顺序、调用 id 配对）必须不变");
  assert.deepEqual(shape(body, protocol), shape(before, protocol));
  assert.equal(texts(body, protocol).length, texts(before, protocol).length, tag + "可折叠文本的个数不变");
  // 逐个位置比对：要么原样，要么变成了桩
  const a = texts(before, protocol);
  const b = texts(body, protocol);
  let stubs = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    assert.ok(isStub(b[i]), tag + "位置 " + i + " 的文本被改成了不是桩的东西");
    stubs++;
  }
  assert.equal(stubs, plan.applied.filter((it) => it.kind !== "args").length, tag + "被改写的文本数应等于被折的单元数");
  // 整个请求仍是合法 JSON，且能原样往返
  assert.deepEqual(JSON.parse(JSON.stringify(body)), body, tag + "JSON 往返");
  // 消息条数不变
  const count = protocol === "responses" ? body.input.length : protocol === "gemini" ? body.contents.length : body.messages.length;
  const countBefore =
    protocol === "responses" ? before.input.length : protocol === "gemini" ? before.contents.length : before.messages.length;
  assert.equal(count, countBefore, tag + "消息条数不变");
}

test("四协议通用不变量：折叠只把单元内容换成桩，结构、配对、其余内容一概不变", () => {
  for (const protocol of PROTOCOLS) {
    const { body, before, plan } = run(typicalScript(), protocol, OPTS);
    assertInvariants(protocol, body, before, plan);
  }
});

test("四协议通用不变量：并行调用（一次多个 tool call）", () => {
  for (const protocol of PROTOCOLS) {
    const script = [{ user: "go" }];
    for (let round = 0; round < 3; round++) {
      script.push({
        calls: [
          { tool: "Bash", input: { command: "ls a" }, result: toolText(9000, "a" + round) },
          { tool: "Read", input: { file_path: "/f/b" }, result: toolText(9000, "b" + round) },
          { tool: "Grep", input: { pattern: "x" }, result: toolText(9000, "c" + round) },
        ],
      });
    }
    script.push({ tool: "Bash", input: { command: "tail" }, result: "ok" });
    const { body, before, plan } = run(script, protocol, OPTS);
    assertInvariants(protocol, body, before, plan);
    // 历史区两轮共 6 个大结果都应被折；最后一轮在新鲜区
    assert.equal(plan.counts.huge, 6, protocol + "：" + JSON.stringify(plan.counts));
    // 每个结果都能找到自己配对的调用行（Responses 里每次调用是单独一个条目，其余协议同一轮共用一条消息）
    for (const it of plan.applied) {
      assert.ok(it.unit.callRow >= 0 && it.unit.callRow < it.unit.row, protocol + "：结果应配对到它之前的调用");
    }
    if (protocol !== "responses") {
      const rows = new Set(plan.applied.map((it) => it.unit.callRow));
      assert.equal(rows.size, 2, protocol + "：三轮并行调用里被折的两轮，各自的三个结果共用一条调用消息");
    }
  }
});

test("四协议通用：桩里的命令预览取自配对的调用参数", () => {
  for (const protocol of PROTOCOLS) {
    const script = [{ user: "s" }, { tool: "Bash", input: { command: "npm run build --prod" }, result: toolText(9000) }];
    for (let i = 0; i < 10; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
    const { plan } = run(script, protocol, OPTS);
    const it = plan.applied.find((x) => x.unit.text === script[1].result);
    assert.ok(it, protocol);
    assert.ok(it.stub.includes("tool result Bash"), protocol + "：" + it.stub.split("\n")[0]);
    assert.ok(it.stub.includes("cmd: npm run build --prod"), protocol);
  }
});

test("四协议通用：小对话不产生折叠", () => {
  for (const protocol of PROTOCOLS) {
    const script = [{ user: "hi" }, { assistant: "hello" }, { tool: "Bash", input: { command: "ls" }, result: "a.txt\nb.txt" }];
    const { body, plan } = run(script, protocol, {});
    assert.equal(plan.applied.length, 0, protocol);
    assert.equal(JSON.stringify(body), JSON.stringify(render(script, protocol, {})), protocol);
  }
});

test("四协议通用：工具调用参数里的超大字符串（如 Write 的 content）在 foldToolArgs=always 时可折", () => {
  for (const protocol of PROTOCOLS) {
    const content = toolText(9000, "w");
    const script = [{ user: "s" }];
    script.push({ tool: "Write", input: { file_path: "/tmp/a.txt", content, mode: "overwrite" }, result: "ok" });
    for (let i = 0; i < 12; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
    // never（默认）与 emergency：常规规则里都不折（emergency 只在安全阀里才动参数）
    for (const mode of ["never", "emergency"]) {
      const { plan } = run(script, protocol, { keepRecentTokens: 2000, foldToolArgs: mode });
      assert.ok(!plan.applied.some((it) => it.unit.text === content), protocol + " " + mode);
    }
    const { body, before, plan } = run(script, protocol, { keepRecentTokens: 2000, foldToolArgs: "always" });
    applyPlan(plan);
    const it = plan.applied.find((x) => x.unit.text === content);
    assert.ok(it, protocol);
    assert.equal(it.unit.kind, "args");
    assert.ok(it.stub.includes("tool call Write args"), protocol);
    // 参数桩里不保留任何正文行：它是模型自己写的内容，留了首尾行会诱导模型下次照着省略中段
    assert.ok(!it.stub.includes(content.slice(0, 60)), protocol + " 参数桩不应包含正文: " + it.stub.slice(0, 200));
    assert.ok(!it.stub.includes(content.slice(-60)), protocol + " 参数桩不应包含正文尾部");
    // 参数里其余的键与值不变，调用的 id/name 不变
    assert.deepEqual(shape(body, protocol), shape(before, protocol), protocol);
    assert.equal(JSON.stringify(body).includes('"mode":"overwrite"') || JSON.stringify(body).includes('\\"mode\\":\\"overwrite\\"'), true, protocol);
    assert.equal(JSON.stringify(body).includes("/tmp/a.txt"), true, protocol);
    // 参数若以 JSON 字符串形式传输，写回后仍须是合法 JSON
    for (const m of protocol === "chat" ? body.messages : protocol === "responses" ? body.input : []) {
      const list = m.tool_calls ? m.tool_calls : m.type === "function_call" ? [m.function || m] : [];
      for (const tc of list) {
        const raw = tc.function ? tc.function.arguments : tc.arguments;
        if (typeof raw === "string") assert.doesNotThrow(() => JSON.parse(raw), protocol);
      }
    }
  }
});

// ———————————————————— Anthropic ————————————————————

test("anthropic：tool_result 的内容是块数组时，只改文本块，图片与缓存断点块原样不动", () => {
  const body = render([], "anthropic", {});
  body.max_tokens = 1000;
  body.messages = [
    { role: "user", content: "look" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "cat x" } }] },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: [
            { type: "text", text: toolText(9000) },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(3000) } },
            { type: "text", text: "second text block" },
            { type: "text", text: "third", cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    },
  ];
  for (let i = 0; i < 12; i++) {
    body.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "p" + i, name: "Bash", input: { command: "x" } }] });
    body.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "p" + i, content: "ok" }] });
  }
  // 手工构造的请求末尾填充行很小，新鲜区按「只保护最后 3 条消息」算
  const plan = planRequest(body, "anthropic", MODEL, resolveOptions({ keepRecentTokens: 0 }));
  assert.equal(plan.applied.length, 1);
  applyPlan(plan);
  const parts = body.messages[2].content[0].content;
  assert.equal(parts.length, 4);
  assert.ok(isStub(parts[0].text));
  assert.deepEqual(parts[1], { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(3000) } });
  assert.equal(parts[2].text, " ");
  assert.equal(parts[3].text, " ");
  assert.deepEqual(parts[3].cache_control, { type: "ephemeral" });
});

test("anthropic：只有图片的 tool_result 不建单元；纯字符串内容是文本单元", () => {
  const body = render([], "anthropic", {});
  body.max_tokens = 1000;
  body.messages = [
    { role: "user", content: "plain string user" },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "orphan",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "B".repeat(3000) } }],
        },
      ],
    },
    { role: "assistant", content: "plain string assistant" },
  ];
  const plan = planRequest(body, "anthropic", MODEL, resolveOptions({ keepRecentMessages: 1, keepRecentTokens: 1 }));
  // 没有任何工具结果文本可折：只有三条短消息，单元都是小文本
  assert.ok(plan);
  // 孤立的 tool_result（没有配对的 tool_use）若带文本，仍可识别与折叠
  body.messages[1].content[0].content.push({ type: "text", text: toolText(9000) });
  const p2 = planRequest(body, "anthropic", MODEL, resolveOptions({ keepRecentMessages: 1, keepRecentTokens: 1 }));
  const it = p2.applied.find((x) => x.unit.kind === "tool");
  assert.ok(it);
  assert.equal(it.unit.callRow, -1);
  assert.equal(it.unit.tool, "");
  assert.ok(!it.stub.includes("cmd:"));
});

test("anthropic：system 是字符串或块数组都能估；thinking 块带签名不被触碰", () => {
  const script = typicalScript();
  const a = render(script, "anthropic", {});
  a.system = "You are terse.";
  const b = render(script, "anthropic", {});
  b.system = [{ type: "text", text: "You are terse." }];
  const o = resolveOptions(OPTS);
  assert.ok(Math.abs(planRequest(a, "anthropic", MODEL, o).raw - planRequest(b, "anthropic", MODEL, o).raw) < 12);
  const withThink = render(script, "anthropic", {});
  withThink.messages[1].content.unshift({ type: "thinking", thinking: "hmm " + "x".repeat(2000), signature: "SIG" });
  const p = planRequest(withThink, "anthropic", MODEL, o);
  applyPlan(p);
  assert.equal(withThink.messages[1].content[0].signature, "SIG");
});

// ———————————————————— OpenAI Chat ————————————————————

test("chat：role=tool 的内容是文本零件数组；system/developer 消息不折", () => {
  const body = render([], "chat", {});
  body.messages = [
    { role: "system", content: toolText(9000, "sys") },
    { role: "developer", content: [{ type: "text", text: toolText(9000, "dev") }] },
    { role: "user", content: "u" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Bash", arguments: '{"command":"ls"}' } }] },
    { role: "tool", tool_call_id: "c1", content: [{ type: "text", text: toolText(9000, "r") }, { type: "text", text: "more" }] },
  ];
  for (let i = 0; i < 12; i++) {
    body.messages.push({ role: "assistant", content: null, tool_calls: [{ id: "p" + i, type: "function", function: { name: "Bash", arguments: "{}" } }] });
    body.messages.push({ role: "tool", tool_call_id: "p" + i, content: "ok" });
  }
  const before = JSON.parse(JSON.stringify(body));
  const plan = planRequest(body, "chat", MODEL, resolveOptions({ keepRecentTokens: 0 }));
  applyPlan(plan);
  assert.deepEqual(shape(body, "chat"), shape(before, "chat"));
  const toolMsg = body.messages[4];
  assert.equal(toolMsg.content.length, 2);
  assert.ok(isStub(toolMsg.content[0].text));
  assert.equal(toolMsg.content[1].text, " ");
  assert.ok(toolMsg.content[0].text.includes("cmd: ls"));
  assert.equal(body.messages[0].content, toolText(9000, "sys"), "system 消息不折");
  assert.equal(body.messages[1].content[0].text, toolText(9000, "dev"), "developer 消息不折");
  assert.equal(body.messages[2].content, "u");
});

test("chat：arguments 不是合法 JSON（流式截断）时不建参数单元；命令预览仍可用", () => {
  const body = render([], "chat", {});
  body.messages = [
    { role: "user", content: "u" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "Write", arguments: '{"file_path":"/a","content":"' + toolText(9000) } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "Bash", arguments: '{"command":"npm t"}' } }] },
    { role: "tool", tool_call_id: "c2", content: toolText(9000, "out") },
  ];
  for (let i = 0; i < 12; i++) {
    body.messages.push({ role: "assistant", content: null, tool_calls: [{ id: "p" + i, type: "function", function: { name: "Bash", arguments: "{}" } }] });
    body.messages.push({ role: "tool", tool_call_id: "p" + i, content: "ok" });
  }
  const plan = planRequest(body, "chat", MODEL, resolveOptions({ keepRecentTokens: 0, foldToolArgs: "always" }));
  assert.ok(!plan.applied.some((it) => it.unit.kind === "args"), "非法 JSON 的参数不建单元");
  const out = plan.applied.find((it) => it.unit.text === toolText(9000, "out"));
  assert.ok(out.stub.includes("cmd: npm t"));
  // role=assistant 的长文本在紧急规则里才折
  body.messages[0].content = toolText(12000, "u");
  const o = resolveOptions({ keepRecentTokens: 500, contextWindow: 60000 });
  const p2 = planRequest(body, "chat", MODEL, o);
  assert.ok(!p2.applied.some((it) => it.unit.role === "user"));
});

// ———————————————————— OpenAI Responses ————————————————————

test("responses：output 是内容数组、custom tool、system 消息、裸字符串项、reasoning 条目", () => {
  const body = render([], "responses", {});
  body.input = [
    "a bare string instruction",
    { type: "message", role: "system", content: [{ type: "input_text", text: toolText(9000, "sys") }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "u" }] },
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "E".repeat(4000) },
    { type: "function_call", call_id: "c1", name: "Bash", arguments: '{"command":"npm i"}' },
    { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: toolText(9000, "o") }, { type: "input_text", text: "tail" }] },
    { type: "custom_tool_call", call_id: "c2", name: "apply_patch", input: toolText(9000, "patch") },
    { type: "custom_tool_call_output", call_id: "c2", output: toolText(9000, "cout") },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: toolText(9000, "a") }] },
  ];
  for (let i = 0; i < 12; i++) {
    body.input.push({ type: "function_call", call_id: "p" + i, name: "Bash", arguments: "{}" });
    body.input.push({ type: "function_call_output", call_id: "p" + i, output: "ok" });
  }
  const before = JSON.parse(JSON.stringify(body));
  const plan = planRequest(body, "responses", MODEL, resolveOptions({ keepRecentTokens: 0 }));
  applyPlan(plan);
  assert.deepEqual(shape(body, "responses"), shape(before, "responses"));
  assert.equal(body.input.length, before.input.length);
  assert.equal(body.input[0], "a bare string instruction");
  assert.equal(body.input[1].content[0].text, toolText(9000, "sys"), "system 消息不折");
  assert.deepEqual(body.input[3], before.input[3], "reasoning 条目原样");
  assert.deepEqual(body.input[4], before.input[4], "调用条目原样");
  assert.ok(isStub(body.input[5].output[0].text));
  assert.equal(body.input[5].output[1].text, " ");
  assert.ok(body.input[5].output[0].text.includes("cmd: npm i"));
  assert.deepEqual(body.input[6], before.input[6], "默认不折调用参数");
  assert.ok(isStub(body.input[7].output));
  assert.ok(body.input[7].output.includes("apply_patch"));
  assert.deepEqual(body.input[8], before.input[8], "assistant 正文只在紧急规则里折");
  // 对象型 arguments 也能识别为调用
  const objArgs = render([], "responses", {});
  objArgs.input = [
    { type: "function_call", call_id: "x1", name: "M", arguments: { command: "obj" } },
    { type: "function_call_output", call_id: "x1", output: toolText(9000) },
  ];
  for (let i = 0; i < 12; i++) {
    objArgs.input.push({ type: "function_call", call_id: "p" + i, name: "Bash", arguments: "{}" });
    objArgs.input.push({ type: "function_call_output", call_id: "p" + i, output: "ok" });
  }
  const p3 = planRequest(objArgs, "responses", MODEL, resolveOptions({ keepRecentTokens: 0 }));
  assert.ok(p3.applied[0].stub.includes("tool result M"));
});

// ———————————————————— Gemini ————————————————————

function geminiWith(responseParts) {
  const body = render([], "gemini", {});
  body.contents = [
    { role: "user", parts: [{ text: "u" }] },
    { role: "model", parts: [{ functionCall: { id: "c1", name: "Bash", args: { command: "npm t" } } }] },
    { role: "user", parts: responseParts },
  ];
  for (let i = 0; i < 12; i++) {
    body.contents.push({ role: "model", parts: [{ functionCall: { id: "p" + i, name: "Bash", args: { command: "x" } } }] });
    body.contents.push({ role: "user", parts: [{ functionResponse: { id: "p" + i, name: "Bash", response: { output: "ok" } } }] });
  }
  return body;
}

test("gemini：functionResponse 的各种形态——单字符串字段、多字符串字段、结构化、纯字符串", () => {
  const o = resolveOptions({ keepRecentTokens: 0 });
  // 1) { output }：只换值，字段名保留
  let body = geminiWith([{ functionResponse: { id: "c1", name: "Bash", response: { output: toolText(9000) } } }]);
  let plan = planRequest(body, "gemini", MODEL, o);
  applyPlan(plan);
  let fr = body.contents[2].parts[0].functionResponse;
  assert.deepEqual(Object.keys(fr.response), ["output"]);
  assert.ok(isStub(fr.response.output));
  assert.ok(fr.response.output.includes("cmd: npm t"));
  assert.equal(fr.id, "c1");
  assert.equal(fr.name, "Bash");
  // 2) 多个字符串字段（content / output 之类）：第一个换成桩，其余置空，字段都还在
  body = geminiWith([
    { functionResponse: { id: "c1", name: "Bash", response: { content: toolText(9000), log: "abc", output: "done" } } },
  ]);
  plan = planRequest(body, "gemini", MODEL, o);
  applyPlan(plan);
  fr = body.contents[2].parts[0].functionResponse;
  assert.deepEqual(Object.keys(fr.response), ["content", "log", "output"]);
  assert.ok(isStub(fr.response.content));
  assert.equal(fr.response.log, "");
  assert.equal(fr.response.output, "");
  // 3) 纯结构化（没有任何字符串字段的大 JSON）：整体换成 { output: 桩 }
  const rows = [];
  for (let i = 0; i < 600; i++) rows.push({ id: i, name: "item" + i, tags: ["a", "b"], score: i / 7 });
  body = geminiWith([{ functionResponse: { id: "c1", name: "Bash", response: { rows, ok: true, count: rows.length } } }]);
  assert.ok(planRequest(body, "gemini", MODEL, o).applied.length === 1, "大 JSON 应成为一个单元");
  plan = planRequest(body, "gemini", MODEL, o);
  applyPlan(plan);
  fr = body.contents[2].parts[0].functionResponse;
  assert.deepEqual(Object.keys(fr.response), ["output"]);
  assert.ok(isStub(fr.response.output));
  // 4) response 是字符串：整体替换
  body = geminiWith([{ functionResponse: { id: "c1", name: "Bash", response: toolText(9000) } }]);
  plan = planRequest(body, "gemini", MODEL, o);
  applyPlan(plan);
  assert.ok(isStub(body.contents[2].parts[0].functionResponse.response));
});

test("gemini：没有 id 时按函数名配对；带 thoughtSignature 或 thought 标记的 part 一概不动", () => {
  const body = render([], "gemini", {});
  body.contents = [
    { role: "user", parts: [{ text: "u" }] },
    { role: "model", parts: [
      { text: "signed text " + "y".repeat(9000), thoughtSignature: "SIG1" },
      { functionCall: { name: "Write", args: { file_path: "/a", content: toolText(9000, "w") } }, thoughtSignature: "SIG2" },
    ] },
    { role: "user", parts: [{ functionResponse: { name: "Write", response: { output: "ok" } } }] },
    { role: "model", parts: [{ text: "thought text " + "z".repeat(9000), thought: true }] },
    { role: "model", parts: [{ text: "answer " + "q".repeat(9000) }] },
    { role: "user", parts: [{ functionResponse: { name: "Read", response: { output: toolText(9000) } } }] },
    { role: "user", parts: [{ text: "next" }] },
  ];
  // 末尾补两轮小调用，让前面的内容都离开新鲜区（这里按「只保护最后 3 条」算）
  for (let i = 0; i < 2; i++) {
    body.contents.push({ role: "model", parts: [{ functionCall: { id: "p" + i, name: "Bash", args: { command: "x" } } }] });
    body.contents.push({ role: "user", parts: [{ functionResponse: { id: "p" + i, name: "Bash", response: { output: "ok" } } }] });
  }
  const before = JSON.parse(JSON.stringify(body));
  const plan = planRequest(body, "gemini", MODEL, resolveOptions({ keepRecentTokens: 0, foldToolArgs: "always" }));
  applyPlan(plan);
  assert.deepEqual(shape(body, "gemini"), shape(before, "gemini"));
  assert.equal(body.contents[1].parts[0].thoughtSignature, "SIG1");
  assert.equal(body.contents[1].parts[0].text, before.contents[1].parts[0].text, "带签名的文本不动");
  assert.equal(body.contents[1].parts[1].thoughtSignature, "SIG2");
  assert.deepEqual(body.contents[1].parts[1].functionCall.args, before.contents[1].parts[1].functionCall.args, "带签名的调用参数不动");
  assert.equal(body.contents[3].parts[0].text, before.contents[3].parts[0].text, "thought 文本不动");
  assert.equal(body.contents[4].parts[0].text, before.contents[4].parts[0].text, "模型正文只在紧急规则里折");
  // 孤立的 Read 响应（前面没有同名调用）：仍可折，只是没有命令预览
  const orphan = plan.applied.find((it) => it.unit.text === toolText(9000));
  assert.ok(orphan);
  assert.equal(orphan.unit.callRow, -1);
});

test("gemini：带 thoughtSignature 的 functionResponse 也一个字节不动（Gemini 3 的函数响应带签名，改了会被拒）", () => {
  const body = render([], "gemini", {});
  body.contents = [
    { role: "user", parts: [{ text: "u" }] },
    { role: "model", parts: [{ functionCall: { id: "c1", name: "Bash", args: { command: "cat big" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c1", name: "Bash", response: { output: toolText(9000) } }, thoughtSignature: "SIG3" }] },
    { role: "model", parts: [{ functionCall: { id: "c2", name: "Bash", args: { command: "cat big" } } }] },
    { role: "user", parts: [{ functionResponse: { id: "c2", name: "Bash", response: { output: toolText(9000) } } }] },
    { role: "user", parts: [{ text: "next" }] },
  ];
  // 末尾补两轮小调用，让前面的内容都离开新鲜区（这里按「只保护最后 3 条」算）
  for (let i = 0; i < 2; i++) {
    body.contents.push({ role: "model", parts: [{ functionCall: { id: "p" + i, name: "Bash", args: { command: "x" } } }] });
    body.contents.push({ role: "user", parts: [{ functionResponse: { id: "p" + i, name: "Bash", response: { output: "ok" } } }] });
  }
  const before = JSON.parse(JSON.stringify(body));
  const plan = planRequest(body, "gemini", MODEL, resolveOptions({ keepRecentTokens: 0 }));
  applyPlan(plan);
  assert.equal(plan.applied.length, 1, "只折不带签名的那个");
  assert.deepEqual(body.contents[2], before.contents[2], "带签名的函数响应逐字节不动");
  assert.ok(isStub(body.contents[4].parts[0].functionResponse.response.output), "不带签名的照常折叠");
});

test("gemini：snake_case 字段写法同样识别", () => {
  const camel = render([], "gemini", {});
  camel.contents = [
    { role: "user", parts: [{ text: "u" }] },
    { role: "model", parts: [{ functionCall: { name: "Bash", args: { command: "npm t" } } }] },
    { role: "user", parts: [{ functionResponse: { name: "Bash", response: { output: toolText(9000) } } }] },
    { role: "user", parts: [{ text: "thanks" }] },
    { role: "model", parts: [{ text: "done" }] },
  ];
  const snake = JSON.parse(JSON.stringify(camel));
  snake.system_instruction = snake.systemInstruction;
  delete snake.systemInstruction;
  snake.contents[1].parts = [{ function_call: { name: "Bash", args: { command: "npm t" } } }];
  snake.contents[2].parts = [{ function_response: { name: "Bash", response: { output: toolText(9000) } } }];
  const o = resolveOptions({ keepRecentMessages: 2, keepRecentTokens: 0 });
  const a = planRequest(camel, "gemini", MODEL, o);
  const b = planRequest(snake, "gemini", MODEL, o);
  assert.deepEqual(a.applied.map((x) => x.stub), b.applied.map((x) => x.stub));
  assert.ok(b.applied[0].stub.includes("cmd: npm t"));
});

// ———————————————————— 协议识别与输出上限 ————————————————————

test("detectProtocol / pickAdapter：按形态识别，magpie 给的协议名优先，对不上时按形态兜底", () => {
  assert.equal(detectProtocol({ contents: [] }), "gemini");
  assert.equal(detectProtocol({ input: [] }), "responses");
  assert.equal(detectProtocol({ messages: [], system: "x" }), "anthropic");
  assert.equal(detectProtocol({ messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "b" }] }] }), "anthropic");
  assert.equal(detectProtocol({ messages: [{ role: "user", content: [{ type: "text", text: "t", cache_control: {} }] }] }), "anthropic");
  assert.equal(detectProtocol({ messages: [{ role: "user", content: "hi" }], anthropic_version: "1" }), "anthropic");
  assert.equal(detectProtocol({ messages: [{ role: "assistant", tool_calls: [] }] }), "chat");
  assert.equal(detectProtocol({ messages: [{ role: "system", content: "s" }] }), "chat");
  assert.equal(detectProtocol({ messages: [{ role: "user", content: "hi" }] }), null, "没有特征的 messages 留给调用方决定");
  assert.equal(detectProtocol(null), null);
  assert.equal(detectProtocol([]), null);
  assert.equal(detectProtocol("x"), null);
  assert.equal(detectProtocol({}), null);
  // magpie 说是 anthropic / chat：只要 body 里有 messages 就信它
  assert.equal(pickAdapter({ messages: [] }, "anthropic").protocol, "anthropic");
  assert.equal(pickAdapter({ messages: [] }, "chat").protocol, "chat");
  // 协议名不认识或对不上：按形态
  assert.equal(pickAdapter({ contents: [] }, "chat").protocol, "gemini");
  assert.equal(pickAdapter({ input: [] }, undefined).protocol, "responses");
  assert.equal(pickAdapter({ messages: [{ role: "user", content: [] }], system: "s" }, "weird").protocol, "anthropic");
  // 形态也对不上：返回 null
  assert.equal(pickAdapter({}, "anthropic"), null);
  assert.equal(pickAdapter(null, "anthropic"), null);
  assert.equal(pickAdapter({ messages: [] }, "constructor"), null, "不能借原型链上的键取到别的东西");
  assert.equal(pickAdapter({ messages: [] }, "__proto__"), null);
});

test("maxOutputTokensOf：四种协议各自的输出上限字段", () => {
  assert.equal(maxOutputTokensOf({ max_tokens: 4096 }, "anthropic"), 4096);
  assert.equal(maxOutputTokensOf({}, "anthropic"), 0);
  assert.equal(maxOutputTokensOf({ max_tokens: "2048" }, "anthropic"), 2048);
  assert.equal(maxOutputTokensOf({ max_tokens: -1 }, "anthropic"), 0);
  assert.equal(maxOutputTokensOf({ max_completion_tokens: 100, max_tokens: 50 }, "chat"), 100);
  assert.equal(maxOutputTokensOf({ max_tokens: 50 }, "chat"), 50);
  assert.equal(maxOutputTokensOf({ max_output_tokens: 300 }, "responses"), 300);
  assert.equal(maxOutputTokensOf({ generationConfig: { maxOutputTokens: 700 } }, "gemini"), 700);
  assert.equal(maxOutputTokensOf({ generation_config: { maxOutputTokens: 701 } }, "gemini"), 701);
  assert.equal(maxOutputTokensOf({}, "gemini"), 0);
});

test("图片等媒体不会被当成可折叠文本，按媒体估 token", () => {
  for (const protocol of PROTOCOLS) {
    const { plan } = run(typicalScript(), protocol, OPTS);
    assert.ok(plan.applied.every((it) => !it.unit.text.startsWith("AAAA")), protocol);
  }
  const body = render([], "anthropic", {});
  const img = "A".repeat(200000);
  body.messages = [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: img } }] }];
  const withImg = planRequest(body, "anthropic", MODEL, resolveOptions({})).raw;
  body.messages = [{ role: "user", content: [{ type: "text", text: "x" }] }];
  const noImg = planRequest(body, "anthropic", MODEL, resolveOptions({})).raw;
  assert.ok(withImg - noImg <= 1600 + 40, "图片按媒体估：" + (withImg - noImg));
  assert.ok(withImg > noImg);
});
