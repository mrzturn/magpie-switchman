// 折叠内核的行为：新鲜区、三道闸、永不折的内容、单调与字节稳定、输出预留、撤销。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveOptions } from "../switchman.options.js";
import { planRequest, scopeFor } from "../switchman.plan.js";
import { applyPlan } from "../switchman.kernel.js";
import { hash64 } from "../switchman.hash.js";
import { isStub } from "../switchman.stub.js";
import { render, toolText, cjkText, typicalScript, texts, PROTOCOLS } from "./fixtures.js";

const MODEL = "test/model";

/** 渲染脚本并算出折叠计划；extra.maxTokens 是请求声明的输出上限（null 表示不声明） */
function planFor(script, protocol, opts, extra) {
  const body = render(script, protocol, extra || {});
  const plan = planRequest(body, protocol, MODEL, resolveOptions(opts || {}));
  return { body, plan };
}

/** 计划里被折原文的内容哈希 → 桩 */
function foldedMap(plan) {
  const m = new Map();
  for (const it of plan.applied) m.set(hash64(it.unit.text), it.stub);
  return m;
}

function foldedTexts(plan) {
  return plan.applied.map((it) => it.unit.text);
}

function refsOf(plan) {
  return plan.applied.map((it) => it.ref + ":" + it.reason);
}

// 测试用的对话都很短，默认的 2 万 token 新鲜区会把它们整个罩住；这里统一用一个小的新鲜区
const SMALL_FRESH = 5000;

test("新鲜区：结尾最近的内容不折，哪怕它很大", () => {
  for (const protocol of PROTOCOLS) {
    const script = typicalScript();
    const fresh = script[script.length - 1].result;
    const big = script[1].result;
    const { plan } = planFor(script, protocol, { keepRecentTokens: SMALL_FRESH });
    const folded = foldedTexts(plan);
    assert.ok(!folded.includes(fresh), protocol + "：新鲜区里的大结果不应被折");
    assert.ok(folded.includes(big), protocol + "：历史区里的大结果应被折");
    assert.ok(plan.freshRows >= 2, protocol + "：新鲜区至少覆盖最后一对调用/结果");
  }
});

test("新鲜区配对扩展：新鲜区里的结果所配对的那次调用也留下", () => {
  const script = [{ user: "go" }];
  for (let i = 0; i < 6; i++) script.push({ tool: "Bash", input: { command: "e" }, result: toolText(300) });
  script.push({ tool: "Write", input: { file_path: "/tmp/w.txt", content: toolText(9000, "w") }, result: "ok" });
  script.push({ tool: "Bash", input: { command: "cat /tmp/w.txt" }, result: toolText(9000, "cat") });
  // 只保护最后 3 条、1 token：最后 3 条是「Write 的结果」和它后面的一对调用/结果。
  // 若没有配对扩展，Write 那次调用所在的行会落进历史区，它的大参数就被折了。
  const { plan } = planFor(script, "anthropic", { keepRecentMessages: 3, keepRecentTokens: 1, foldToolArgs: "always" });
  const writeArgs = script[7].input.content;
  assert.equal(plan.protectFrom, 13, "新鲜区应从 Write 那次调用所在的行开始");
  assert.ok(!foldedTexts(plan).includes(writeArgs), "最后一次调用的参数应随其结果一起留在新鲜区");
  // 对照：只保护最后 1 条时，Write 的结果已在历史区，它的大参数才可以折
  const less = planFor(script, "anthropic", { keepRecentMessages: 1, keepRecentTokens: 1, foldToolArgs: "always" }).plan;
  assert.ok(foldedTexts(less).includes(writeArgs), "Write 的结果离开新鲜区后，它的大参数才可折");
});

test("huge 规则：历史区里超过 hugeToolTokens 的工具结果离开新鲜区就折，与总压力无关", () => {
  for (const protocol of PROTOCOLS) {
    const script = [{ user: "hi" }, { tool: "Bash", input: { command: "cat big" }, result: toolText(9000) }];
    script.push({ tool: "Bash", input: { command: "cat small" }, result: toolText(500) });
    // 再补几轮，把上面两个结果推出新鲜区
    for (let i = 0; i < 12; i++) script.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(300) });
    const { plan } = planFor(script, protocol, { keepRecentTokens: 3000 });
    assert.equal(plan.counts.huge, 1, protocol + "：" + JSON.stringify(plan.counts));
    assert.equal(plan.counts.budget, 0, protocol);
    assert.equal(plan.counts.emergency, 0, protocol);
    assert.equal(plan.applied[0].reason, "huge");
    assert.ok(plan.raw < plan.budget, protocol + "：此时总压力远低于预算");
  }
});

test("预算规则：前缀可见量没超预算时不折；超过之后，离开新鲜区的中等结果才开始折", () => {
  const opts = { contextWindow: 40000, hugeToolTokens: 100000, minFoldTokens: 800, keepRecentTokens: 2000 };
  const extra = { maxTokens: 4000 };
  for (const protocol of PROTOCOLS) {
    const script = [{ user: "start" }];
    // 16 轮中等结果（每轮约 1500 token），总量会越过预算
    for (let i = 0; i < 16; i++) script.push({ tool: "Bash", input: { command: "step " + i }, result: toolText(1500, "s" + i) });
    const { plan } = planFor(script, protocol, opts, extra);
    assert.ok(plan.counts.budget > 0, protocol + "：应触发预算规则 " + JSON.stringify(plan.counts));
    assert.equal(plan.counts.huge, 0, protocol);
    assert.equal(plan.counts.emergency, 0, protocol);
    // 被折的都是「越过预算点之后」的结果：第一个被折的之前，所有结果都保留
    const results = script.filter((s) => s.tool).map((s) => s.result);
    const firstFolded = results.findIndex((r) => plan.applied.some((it) => it.unit.text === r));
    assert.ok(firstFolded > 0, protocol + "：预算点之前应有保留的结果");
    for (let k = 0; k < firstFolded; k++) {
      assert.ok(!plan.applied.some((it) => it.unit.text === results[k]), protocol + "：预算点之前的结果不应被折");
    }
    // 新鲜区内的不折
    assert.ok(!plan.applied.some((it) => it.unit.text === results[results.length - 1]), protocol + "：新鲜区内的结果不应被折");
  }
});

test("用户消息与 system 永不在常规规则里折；思考内容只计 token、不建单元", () => {
  const longUser = toolText(9000, "u");
  const script = [{ user: longUser }];
  for (let i = 0; i < 14; i++) script.push({ tool: "Bash", input: { command: "e" }, result: toolText(300) });
  for (const protocol of PROTOCOLS) {
    const { body, plan } = planFor(
      script,
      protocol,
      { hugeToolTokens: 100000, contextWindow: 30000, keepRecentTokens: 2000 },
      { maxTokens: 3000 },
    );
    assert.ok(!plan.applied.some((it) => it.unit.role === "user" || it.unit.role === "system"), protocol);
    assert.ok(plan.applied.every((it) => it.unit.kind !== "text" || it.unit.role === "assistant"), protocol);
    applyPlan(plan);
    assert.ok(JSON.stringify(body).includes(JSON.stringify(longUser).slice(1, -1)), protocol + "：用户消息必须原样在线上");
  }
  // Anthropic 的 thinking 块带签名：只计入 token，不成为单元
  const base = [{ user: "q" }, { tool: "Bash", input: { command: "ls" }, result: toolText(9000) }];
  const body = render(base, "anthropic", {});
  const think = "Let me think about this carefully. ".repeat(400);
  body.messages[1].content.unshift({ type: "thinking", thinking: think, signature: "sig-abc" });
  const o = resolveOptions({ keepRecentTokens: 100 });
  const plan = planRequest(body, "anthropic", MODEL, o);
  const plan2 = planRequest(render(base, "anthropic", {}), "anthropic", MODEL, o);
  assert.ok(!plan.applied.some((it) => it.unit.text === think), "thinking 不应成为可折叠单元");
  assert.ok(plan.raw > plan2.raw, "thinking 计入 token");
  applyPlan(plan);
  assert.equal(body.messages[1].content[0].thinking, think);
  assert.equal(body.messages[1].content[0].signature, "sig-abc");
});

test("折了必须更省：桩超过原文一半的单元不折", () => {
  // 单行的中文结果：头尾预览只能是同一行，桩的说明文字加预览超过原文的一半
  const short = "中文结果".repeat(70);
  const script = [{ user: "go" }, { tool: "Bash", input: { command: "zh" }, result: short }];
  for (let i = 0; i < 4; i++) script.push({ tool: "Bash", input: { command: "pad" }, result: toolText(300) });
  for (const protocol of PROTOCOLS) {
    const { plan } = planFor(
      script,
      protocol,
      {
        hugeToolTokens: 200,
        minFoldTokens: 200,
        emergencyMinToolTokens: 200,
        emergencyTextTokens: 200,
        keepRecentTokens: 1000,
      },
      { maxTokens: 1000 },
    );
    const unit = plan.applied.find((x) => x.unit.text === short);
    assert.equal(unit, undefined, protocol + "：桩超过原文一半的单元不应被折");
    for (const it of plan.applied) assert.ok(it.stubTokens * 2 <= it.unit.tokens, protocol);
  }
});

test("中小结果：完整预览太贵时自动缩成一行头一行尾，照样折得动", () => {
  const medium = cjkText(280);
  const script = [{ user: "go" }, { tool: "Bash", input: { command: "zh" }, result: medium }];
  for (let i = 0; i < 4; i++) script.push({ tool: "Bash", input: { command: "pad" }, result: toolText(300) });
  for (const protocol of PROTOCOLS) {
    const it = planFor(
      script,
      protocol,
      { hugeToolTokens: 300, minFoldTokens: 300, keepRecentTokens: 1000 },
      { maxTokens: 1000 },
    ).plan.applied.find((x) => x.unit.text === medium);
    assert.ok(it, protocol + "：这个中等大小的中文结果应被折");
    assert.ok(it.stubTokens * 2 <= it.unit.tokens, protocol);
    // 瘦身后的桩：说明行、一行头、省略标记、一行尾、归档路径
    assert.ok(it.stub.split("\n").length <= 6, protocol + "：桩应使用瘦身预览 " + it.stub.split("\n").length);
  }
});

test("紧急安全阀：可见量压不到 emergency 以下时折更多种类，直到降到 target；新鲜区不动", () => {
  const opts = {
    contextWindow: 30000,
    keepRecentTokens: 1500,
    minFoldTokens: 50000,
    hugeToolTokens: 100000,
    emergencyTextTokens: 1000,
    emergencyMinToolTokens: 600,
  };
  const extra = { maxTokens: 2000 };
  const script = [{ user: "start" }];
  // 大量正文与结果撑高可见量；常规规则被阈值挡住，只剩紧急规则能压
  for (let i = 0; i < 14; i++) {
    script.push({ assistant: toolText(1500, "a" + i) });
    script.push({ tool: "Bash", input: { command: "c" }, result: toolText(1200, "r" + i) });
  }
  for (const protocol of PROTOCOLS) {
    const { body, plan } = planFor(script, protocol, opts, extra);
    assert.ok(plan.counts.emergency > 0, protocol + "：应触发紧急规则 " + JSON.stringify(plan.counts));
    assert.ok(plan.after <= plan.target, protocol + "：应折到目标以下");
    assert.ok(plan.emergency <= 30000 - 2000, protocol + "：输出预留从窗口里扣除");
    // 新鲜区里的不动
    const last = script[script.length - 1].result;
    assert.ok(!plan.applied.some((it) => it.unit.text === last), protocol + "：新鲜区内不折");
    // 短的用户消息不折
    assert.ok(!plan.applied.some((it) => it.unit.role === "user"), protocol);
    applyPlan(plan);
    assert.ok(texts(body, protocol).includes(last), protocol);
  }
});

test("紧急安全阀里，超过 userFoldTokens 的超长用户消息（粘贴的日志）才会被折", () => {
  const pasted = toolText(12000, "p");
  const script = [{ user: pasted }];
  for (let i = 0; i < 6; i++) script.push({ assistant: toolText(1500, "a" + i) });
  const { plan } = planFor(
    script,
    "anthropic",
    { contextWindow: 15000, keepRecentTokens: 800, minFoldTokens: 50000, emergencyTextTokens: 1000, userFoldTokens: 8000 },
    { maxTokens: 1000 },
  );
  assert.ok(plan.counts.emergency > 0, "应触发紧急规则");
  assert.ok(foldedTexts(plan).includes(pasted), "超过阈值的粘贴内容应可折");
  // 阈值调大后同一条消息不折
  const kept = planFor(
    script,
    "anthropic",
    { contextWindow: 15000, keepRecentTokens: 800, minFoldTokens: 50000, emergencyTextTokens: 1000, userFoldTokens: 90000 },
    { maxTokens: 1000 },
  ).plan;
  assert.ok(!foldedTexts(kept).includes(pasted));
});

test("单调与字节稳定：历史变长后，上一轮折过的单元不会复原，桩逐字节不变", () => {
  const script = [{ user: "start" }];
  for (let i = 0; i < 24; i++) {
    script.push({ tool: "Bash", input: { command: "step " + i }, result: toolText(i % 3 === 0 ? 5000 : 1400, "s" + i) });
  }
  for (const protocol of PROTOCOLS) {
    let prev = new Map();
    let checked = 0;
    for (let end = 2; end <= script.length; end++) {
      const { body, plan } = planFor(script.slice(0, end), protocol, { contextWindow: 60000, keepRecentTokens: 2500 }, { maxTokens: 4000 });
      const now = foldedMap(plan);
      const present = new Set(texts(body, protocol).map((t) => hash64(t)));
      for (const [ref, stub] of prev) {
        if (!present.has(ref)) continue; // 已不在历史里（被客户端删掉）的不要求
        assert.ok(now.has(ref), protocol + "：第 " + end + " 步，上一轮已折的单元复原了");
        assert.equal(now.get(ref), stub, protocol + "：桩的字节变了");
        checked++;
      }
      prev = now;
    }
    assert.ok(checked > 20, protocol + "：这条序列应产生足够多的稳定性检查（实际 " + checked + "）");
  }
});

test("确定性：同一请求算两次，折叠集合与桩完全相同", () => {
  const body = render(typicalScript(), "anthropic", {});
  const o = resolveOptions({ contextWindow: 60000, keepRecentTokens: 3000 });
  const a = planRequest(structuredClone(body), "anthropic", MODEL, o);
  const b = planRequest(structuredClone(body), "anthropic", MODEL, o);
  assert.deepEqual(refsOf(a), refsOf(b));
  assert.equal(a.raw, b.raw);
  assert.equal(a.after, b.after);
  assert.equal(a.protectFrom, b.protectFrom);
});

test("输出预留：取「窗口 × 比例」与「请求的 max tokens（夹在 5%–50%）」的较大者", () => {
  const script = typicalScript();
  // 没声明：按窗口的 25% 预留 → 可用 150000
  const none = planFor(script, "anthropic", { contextWindow: 200000 }, { maxTokens: null }).plan;
  assert.equal(none.emergency, Math.floor(150000 * 0.97));
  assert.equal(none.budget, 110000);
  assert.equal(none.target, 120000);
  // 声明得很大：夹到窗口的 50% → 可用 100000
  const big = planFor(script, "anthropic", { contextWindow: 200000 }, { maxTokens: 190000 }).plan;
  assert.equal(big.budget, 85000);
  assert.equal(big.emergency, 97000);
  assert.equal(big.target, 80000);
  // 声明得很小：低于比例下限，等于没声明
  const tiny = planFor(script, "anthropic", { contextWindow: 200000 }, { maxTokens: 100 }).plan;
  assert.equal(tiny.emergency, none.emergency);
  // 四种协议都读得到各自的输出上限字段
  for (const protocol of PROTOCOLS) {
    const p = planFor(script, protocol, { contextWindow: 200000 }, { maxTokens: 190000 }).plan;
    assert.equal(p.budget, 85000, protocol);
  }
});

test("输出预留不会被每轮重算的 max tokens 牵着走（ZCode 按「窗口 − 上一轮输入」设 max tokens）", () => {
  const script = typicalScript();
  const at = (maxTokens) => planFor(script, "anthropic", { contextWindow: 500000 }, { maxTokens }).plan;
  const a = at(72165);
  const b = at(110288);
  const c = at(128000);
  // 没到比例下限时阈值纹丝不动；超过后只会单调收紧，且变化很小
  assert.equal(a.emergency, b.emergency);
  assert.ok(c.emergency < b.emergency, "上限时略收紧");
  assert.ok((b.emergency - c.emergency) / b.emergency < 0.02);
  for (const p of [a, b, c]) assert.equal(p.budget, 275000);
  // 比例本身可以调：这里下限提到 50%，远小于它的 max tokens 不再起作用
  const half = planFor(script, "anthropic", { contextWindow: 100000, outputReserveRatio: 0.5 }, { maxTokens: 1000 }).plan;
  assert.equal(half.emergency, 48500);
});

test("tokenScale：整体放大估算会让折叠更多，而不是更少", () => {
  const script = [{ user: "s" }];
  for (let i = 0; i < 20; i++) script.push({ tool: "Bash", input: { command: "c" }, result: toolText(1500) });
  const base = planFor(script, "anthropic", { contextWindow: 30000, hugeToolTokens: 100000, keepRecentTokens: 2000 }, { maxTokens: 4000 }).plan;
  const scaled = planFor(
    script,
    "anthropic",
    { contextWindow: 30000, hugeToolTokens: 100000, keepRecentTokens: 2000, tokenScale: 2 },
    { maxTokens: 4000 },
  ).plan;
  assert.ok(base.applied.length > 0, "基线应有折叠");
  assert.ok(scaled.applied.length >= base.applied.length);
  assert.ok(Math.abs(scaled.raw / base.raw - 2) < 0.05);
});

test("写回后可整体撤销，撤销后与原请求逐字节相同", () => {
  // 三个大结果，尾部补几轮把前两个推出新鲜区
  const script = [{ user: "s" }];
  for (let i = 0; i < 3; i++) script.push({ tool: "Bash", input: { command: "cat f" + i }, result: toolText(9000, "f" + i) });
  for (let i = 0; i < 10; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
  for (const protocol of PROTOCOLS) {
    const { body, plan } = planFor(script, protocol, { keepRecentTokens: 3000 });
    const before = JSON.stringify(body);
    const undo = [];
    for (const it of plan.applied) undo.push(it.unit.set(it.stub));
    const after = JSON.stringify(body);
    assert.ok(plan.applied.length >= 2, protocol + "：应有折叠 " + plan.applied.length);
    assert.notEqual(after, before, protocol);
    assert.ok(after.length < before.length, protocol + "：折叠后请求应变小");
    for (let i = undo.length - 1; i >= 0; i--) undo[i]();
    assert.ok(JSON.stringify(body) === before, protocol + "：撤销后应与原请求相同");
  }
});

test("applyPlan：写回途中出错时整体回滚，不留下改了一半的请求", () => {
  const script = [{ user: "s" }];
  for (let i = 0; i < 3; i++) script.push({ tool: "Bash", input: { command: "cat f" + i }, result: toolText(9000, "f" + i) });
  for (let i = 0; i < 10; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
  const { body, plan } = planFor(script, "anthropic", { keepRecentTokens: 3000 });
  const before = JSON.stringify(body);
  assert.ok(plan.applied.length >= 2);
  const last = plan.applied[plan.applied.length - 1];
  const realSet = last.unit.set;
  last.unit.set = () => {
    throw new Error("boom");
  };
  assert.throws(() => applyPlan(plan), /boom/);
  assert.ok(JSON.stringify(body) === before, "回滚后应与原请求相同");
  last.unit.set = realSet;
  applyPlan(plan);
  assert.notEqual(JSON.stringify(body), before);
});

test("幂等：对已经折叠过的请求再算一次，不会二次折叠", () => {
  for (const protocol of PROTOCOLS) {
    const { body, plan } = planFor(typicalScript(), protocol, { keepRecentTokens: 3000 });
    applyPlan(plan);
    const again = planRequest(body, protocol, MODEL, resolveOptions({ keepRecentTokens: 3000 }));
    assert.equal(again.applied.length, 0, protocol);
    assert.ok(texts(body, protocol).some((t) => isStub(t)), protocol + "：应有桩在线上");
  }
});

test("桩里带着取回所需的全部信息：ref、大小、命令、归档路径", () => {
  const script = [{ user: "s" }, { tool: "Bash", input: { command: "npm run build" }, result: toolText(9000) }];
  for (let i = 0; i < 12; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
  const it = planFor(script, "chat", { archiveDir: "/tmp/sw-archive", keepRecentTokens: 3000 }).plan.applied.find(
    (x) => x.unit.text === script[1].result,
  );
  assert.ok(it, "大结果应被折");
  assert.ok(it.stub.includes("tool result Bash"));
  assert.ok(it.stub.includes("cmd: npm run build"));
  assert.ok(it.stub.includes("ref " + it.ref));
  assert.ok(it.stub.includes("/tmp/sw-archive/" + it.ref.slice(0, 2) + "/" + it.ref + ".txt"));
  // 关掉归档后桩里不再给路径
  const off = planFor(script, "chat", { archive: false, keepRecentTokens: 3000 }).plan.applied.find(
    (x) => x.unit.text === script[1].result,
  );
  assert.ok(!off.stub.includes("[full text:"));
});

test("scopeFor：off、agent 白名单", () => {
  assert.equal(scopeFor(resolveOptions({ mode: "off" }), "anthropic", "zcode"), null);
  assert.equal(scopeFor(resolveOptions({ agents: ["ZCode"] }), "anthropic", "zcode"), "anthropic");
  assert.equal(scopeFor(resolveOptions({ agents: ["zcode"] }), "anthropic", "claude-code"), null);
  assert.equal(scopeFor(resolveOptions({ agents: ["zcode"] }), "anthropic", undefined), null);
  assert.equal(scopeFor(resolveOptions({}), "anthropic", "anyone"), "anthropic");
  assert.equal(scopeFor(resolveOptions({}), undefined, "anyone"), null);
});

test("协议范围：不在允许列表里的协议原样放行（返回 null）", () => {
  const o = resolveOptions({});
  const anthropic = render(typicalScript(), "anthropic", {});
  const gemini = render(typicalScript(), "gemini", {});
  assert.equal(planRequest(anthropic, "anthropic", MODEL, resolveOptions({ protocols: ["chat"] })), null);
  assert.ok(planRequest(anthropic, "anthropic", MODEL, resolveOptions({ protocols: ["Messages"] })));
  assert.equal(planRequest(gemini, "gemini", MODEL, resolveOptions({ protocols: ["chat"] })), null);
  assert.ok(planRequest(gemini, "gemini", MODEL, resolveOptions({ protocols: ["google"] })));
  assert.ok(o);
});

test("planRequest：对不上号的请求形态返回 null，空的会话也返回 null", () => {
  const o = resolveOptions({});
  assert.equal(planRequest({}, "anthropic", MODEL, o), null);
  assert.equal(planRequest(null, "anthropic", MODEL, o), null);
  assert.equal(planRequest([], "anthropic", MODEL, o), null);
  assert.equal(planRequest({ messages: [] }, "anthropic", MODEL, o), null);
  assert.equal(planRequest({ contents: [] }, "gemini", MODEL, o), null);
  assert.equal(planRequest({ input: [] }, "responses", MODEL, o), null);
  assert.equal(planRequest("a string", "anthropic", MODEL, o), null);
  // magpie 给的协议名与请求体形态对不上：按形态兜底
  assert.equal(planRequest(render(typicalScript(), "gemini", {}), "chat", MODEL, o).protocol, "gemini");
  assert.equal(planRequest(render(typicalScript(), "anthropic", {}), "weird", MODEL, o).protocol, "anthropic");
  assert.equal(planRequest(render(typicalScript(), "responses", {}), undefined, MODEL, o).protocol, "responses");
});
