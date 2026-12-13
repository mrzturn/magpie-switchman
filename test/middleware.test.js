// magpie 入口的契约：不折就返回 undefined 原样放行；折了返回改写后的请求体；任何异常都放行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { onRequest, onEvent, events, usageOf } from "../switchman.middleware.js";
import { isStub } from "../switchman.stub.js";
import { render, toolText, typicalScript } from "./fixtures.js";

/** 造一个会产生折叠的请求（四协议任选其一） */
function foldable(protocol) {
  const script = [{ user: "s" }];
  for (let i = 0; i < 3; i++) script.push({ tool: "Bash", input: { command: "cat f" + i }, result: toolText(9000, "f" + i) });
  for (let i = 0; i < 12; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
  return render(script, protocol, { maxTokens: 4000 });
}

function ctxOf(options, protocol, agent) {
  return { protocol, model: "test/model", stream: true, agent, options, state: {} };
}

/** 临时接管 console，收集中间件打出的日志 */
function capture(fn) {
  const logs = [];
  const oldLog = console.log;
  const oldWarn = console.warn;
  console.log = (...a) => logs.push(["log", a.join(" ")]);
  console.warn = (...a) => logs.push(["warn", a.join(" ")]);
  try {
    return { value: fn(), logs };
  } finally {
    console.log = oldLog;
    console.warn = oldWarn;
  }
}

test("events：只订阅带 usage 的两个流事件，不给别的流事件增加开销", () => {
  assert.deepEqual([...events], ["message_start", "response.completed", "response.incomplete"]);
});

test("没有可折的内容时返回 undefined，请求体一个字节不动（magpie 原字节放行）", () => {
  const body = render([{ user: "hi" }, { assistant: "hello" }], "anthropic", {});
  const before = JSON.stringify(body);
  const r = capture(() => onRequest(body, ctxOf({}, "anthropic", "zcode")));
  assert.equal(r.value, undefined);
  assert.equal(JSON.stringify(body), before);
  assert.equal(r.logs.length, 0, "没有折叠时不打日志");
});

test("有折叠时返回同一个请求体对象（已改写），并留下统计与一行日志", () => {
  const body = foldable("anthropic");
  const before = JSON.stringify(body);
  const ctx = ctxOf({}, "anthropic", "zcode");
  const r = capture(() => onRequest(body, ctx));
  assert.equal(r.value, body, "返回的必须是同一个对象");
  assert.notEqual(JSON.stringify(body), before);
  assert.ok(JSON.stringify(body).length < before.length);
  assert.ok(ctx.state.switchman.folded > 0);
  assert.ok(ctx.state.switchman.raw > ctx.state.switchman.after);
  assert.equal(r.logs.length, 1);
  assert.ok(r.logs[0][1].startsWith("switchman zcode/anthropic [fold] folded "), r.logs[0][1]);
  assert.ok(r.logs[0][1].includes("est "));
});

test("四协议都能从入口走通", () => {
  for (const protocol of ["anthropic", "chat", "responses", "gemini"]) {
    const body = foldable(protocol);
    const before = JSON.stringify(body);
    const r = capture(() => onRequest(body, ctxOf({}, protocol, "zcode")));
    assert.equal(r.value, body, protocol);
    assert.ok(JSON.stringify(body).length < before.length, protocol);
  }
});

test("mode=log：只统计不改写", () => {
  const body = foldable("anthropic");
  const before = JSON.stringify(body);
  const r = capture(() => onRequest(body, ctxOf({ mode: "log" }, "anthropic", "zcode")));
  assert.equal(r.value, undefined);
  assert.equal(JSON.stringify(body), before);
  assert.equal(r.logs.length, 1);
  assert.ok(r.logs[0][1].startsWith("switchman zcode/anthropic [log] folded "), r.logs[0][1]);
  assert.ok(/\[log\] folded [1-9]/.test(r.logs[0][1]), r.logs[0][1]);
});

test("mode=off：完全不工作，也不打日志", () => {
  const body = foldable("anthropic");
  const before = JSON.stringify(body);
  const r = capture(() => onRequest(body, ctxOf({ mode: "off" }, "anthropic", "zcode")));
  assert.equal(r.value, undefined);
  assert.equal(JSON.stringify(body), before);
  assert.equal(r.logs.length, 0);
});

test("agents 白名单：只对名单里的 Agent 生效（大小写不敏感）", () => {
  const body = foldable("anthropic");
  const before = JSON.stringify(body);
  assert.equal(capture(() => onRequest(body, ctxOf({ agents: "claude-code" }, "anthropic", "zcode"))).value, undefined);
  assert.equal(JSON.stringify(body), before);
  const hit = foldable("anthropic");
  assert.equal(capture(() => onRequest(hit, ctxOf({ agents: ["ZCode"], log: "never" }, "anthropic", "zcode"))).value, hit);
  // 请求没带 Agent 名时，只要配了白名单就不处理（宁可不动，也不猜）
  assert.equal(capture(() => onRequest(foldable("anthropic"), ctxOf({ agents: ["zcode"], log: "never" }, "anthropic", undefined))).value, undefined);
});

test("log=never：不打日志，照常折叠", () => {
  const body = foldable("anthropic");
  const r = capture(() => onRequest(body, ctxOf({ log: "never" }, "anthropic", "zcode")));
  assert.equal(r.value, body);
  assert.equal(r.logs.length, 0);
});

test("log=always：没有折叠的请求也打一行", () => {
  const body = render([{ user: "hi" }, { assistant: "hello" }], "anthropic", {});
  const r = capture(() => onRequest(body, ctxOf({ log: "always" }, "anthropic", "zcode")));
  assert.equal(r.value, undefined);
  assert.equal(r.logs.length, 1);
  assert.ok(r.logs[0][1].includes("folded 0"));
});

test("logUsage=false：不在请求状态里留统计，onEvent 也就静默", () => {
  const body = foldable("anthropic");
  const ctx = ctxOf({ log: "never", logUsage: false }, "anthropic", "zcode");
  assert.equal(onRequest(body, ctx), body);
  assert.equal(ctx.state.switchman, undefined);
  const r = capture(() => onEvent({ type: "message_start", message: { usage: { input_tokens: 10 } } }, ctx));
  assert.equal(r.logs.length, 0);
});

test("异常输入一律放行，绝不抛错", () => {
  for (const bad of [null, undefined, "string", 42, [], {}, { messages: "not an array" }, { messages: [] }]) {
    const ctx = ctxOf({}, "anthropic", "zcode");
    assert.equal(capture(() => onRequest(bad, ctx)).value, undefined, String(bad));
    assert.equal(ctx.state.switchman, undefined);
  }
  const body = foldable("anthropic");
  const before = JSON.stringify(body);
  assert.equal(capture(() => onRequest(body, null)).value, undefined);
  assert.equal(capture(() => onRequest(body, undefined)).value, undefined);
  assert.equal(capture(() => onRequest(body, {})).value, undefined);
  assert.equal(JSON.stringify(body), before);
  // ctx 缺字段：没有 options / model / agent / state 都照样工作
  const bare = foldable("chat");
  assert.equal(capture(() => onRequest(bare, { protocol: "chat", state: {} })).value, bare);
  assert.equal(capture(() => onRequest(foldable("anthropic"), { protocol: "anthropic", state: null, options: { logUsage: true } })).value !== undefined, true);
  // 连协议名都没有：不猜，原样放行
  assert.equal(capture(() => onRequest(foldable("chat"), { state: {} })).value, undefined);
  // ctx.state 不是对象也不能因此失败
  const noState = foldable("anthropic");
  assert.equal(capture(() => onRequest(noState, { protocol: "anthropic", state: "junk", options: { log: "never" } })).value, noState);
});

test("处理途中出错：放行原请求，打一条告警，请求体不被改了一半", () => {
  const body = foldable("anthropic");
  // 让某条消息在读取时抛错，模拟任何意料之外的结构
  const target = body.messages[2];
  let real = target.content;
  Object.defineProperty(target, "content", {
    configurable: true,
    get() {
      throw new Error("poisoned getter");
    },
    set(v) {
      real = v;
    },
  });
  const r = capture(() => onRequest(body, ctxOf({}, "anthropic", "zcode")));
  assert.equal(r.value, undefined);
  assert.equal(r.logs.length, 1);
  assert.equal(r.logs[0][0], "warn");
  assert.ok(r.logs[0][1].includes("passes through unchanged"));
});

test("usageOf：三家协议的 usage 语义不同——Anthropic 的 input_tokens 不含缓存，OpenAI 的已含", () => {
  assert.deepEqual(usageOf({ input_tokens: 1200, cache_read_input_tokens: 30000, cache_creation_input_tokens: 500, output_tokens: 1 }), {
    input: 31700,
    cached: 30000,
  });
  assert.deepEqual(usageOf({ prompt_tokens: 5000, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4000 } }), {
    input: 5000,
    cached: 4000,
  });
  assert.deepEqual(usageOf({ input_tokens: 5000, output_tokens: 3, input_tokens_details: { cached_tokens: 4000 } }), {
    input: 5000,
    cached: 4000,
  });
  assert.deepEqual(usageOf({ input_tokens: 0 }), { input: 0, cached: 0 });
  assert.deepEqual(usageOf({}), { input: 0, cached: 0 });
  assert.deepEqual(usageOf({ input_tokens: "x", cached_tokens: "y" }), { input: 0, cached: 0 });
});

test("onEvent：有统计时把真实的输入 token 数与估算值对照打出来；没有统计时静默", () => {
  const body = foldable("anthropic");
  const ctx = ctxOf({}, "anthropic", "zcode");
  capture(() => onRequest(body, ctx));
  const anthropic = capture(() =>
    onEvent({ type: "message_start", message: { usage: { input_tokens: 1200, cache_read_input_tokens: 30000, cache_creation_input_tokens: 0, output_tokens: 1 } } }, ctx),
  );
  assert.equal(anthropic.logs.length, 1);
  assert.ok(anthropic.logs[0][1].includes("actual input 31200 tok"), anthropic.logs[0][1]);
  assert.ok(anthropic.logs[0][1].includes("cache read 30000"), anthropic.logs[0][1]);
  const responses = capture(() =>
    onEvent({ type: "response.completed", response: { usage: { input_tokens: 5000, input_tokens_details: { cached_tokens: 4000 }, output_tokens: 3 } } }, ctx),
  );
  assert.equal(responses.logs.length, 1);
  assert.ok(responses.logs[0][1].includes("actual input 5000 tok"), responses.logs[0][1]);
  assert.ok(responses.logs[0][1].includes("cache read 4000"), responses.logs[0][1]);
  // 没有 usage 的事件、没有统计的请求、畸形事件：都静默且不抛错
  const quiet = ctxOf({}, "anthropic", "zcode");
  for (const ev of [{ type: "message_start", message: {} }, {}, null, "x", { message: null }]) {
    assert.equal(capture(() => onEvent(ev, ctx)).logs.length, 0, JSON.stringify(ev));
    assert.equal(capture(() => onEvent(ev, quiet)).logs.length, 0);
    assert.equal(capture(() => onEvent(ev, null)).logs.length, 0);
  }
});

test("onEvent：统计里不带缓存字段时如实说没上报，不打印误导性的 cache read 0", () => {
  // 实测里事件 usage 不带缓存字段，而上游其实命中了：打印 0 会让人误判成缓存丢了
  const body = foldable("anthropic");
  const ctx = ctxOf({}, "anthropic", "zcode");
  capture(() => onRequest(body, ctx));
  const bare = capture(() => onEvent({ type: "message_start", message: { usage: { input_tokens: 257000, output_tokens: 1 } } }, ctx));
  assert.equal(bare.logs.length, 1);
  const line = bare.logs[0][1];
  assert.ok(line.includes("actual input 257k tok"), line);
  assert.ok(line.includes("cache read not reported"), line);
  assert.equal(line.includes("cache read 0"), false, line);
});

test("默认配置下，典型对话里只有历史区的大结果被折，新鲜区里的大结果仍是原文", () => {
  const script = typicalScript();
  const body = render(script, "anthropic", { maxTokens: 4000 });
  onRequest(body, ctxOf({ keepRecentTokens: 3000, log: "never" }, "anthropic", "zcode"));
  // messages[2] 是第一个大结果（历史区）；最后一条消息是最后一轮的结果（新鲜区）
  assert.ok(isStub(body.messages[2].content[0].content), "历史区里的大结果应被折");
  assert.equal(body.messages[body.messages.length - 1].content[0].content, script[script.length - 1].result, "新鲜区里的大结果应原样保留");
});
