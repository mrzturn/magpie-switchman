// 网关侧每请求处理的完整链路（真实文件系统，临时目录）：
// 一个请求进来 → 认工具 → CCR 折叠 → 摘要视图 → 写回 → 落盘；下一个请求接着上一个的状态；
// 响应的 usage 被记下来供下一次触发判断使用。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOptions } from "../switchman.options.js";
import { resetSessionCaches } from "../switchman.session.js";
import { resetPublishState } from "../switchman.kernel-publish.js";
import { runSummaryRequest, recordUsage, pickCompressTool, sessionKeyOfCtx, formatSummaryLog } from "../switchman.gateway.js";
import { toolText } from "./fixtures.js";

const PLUGIN_DIR = path.resolve(new URL("..", import.meta.url).pathname);
const T = (n) => "mcp__plugin_switchman_switchman-zcode__" + n;
const TOOLS = ["compress", "decompress", "search_context", "acp_status"].map((n) => ({ name: T(n), description: n, input_schema: { type: "object", properties: {} } }));

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  resetSessionCaches();
  resetPublishState();
});
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-gw-"));
  tmpDirs.push(d);
  return d;
}
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}
function options(dir) {
  return resolveOptions({ archiveDir: fileIn(dir, "archive"), sessionsDir: fileIn(dir, "sessions"), kernelDir: fileIn(dir, "kernel") });
}
function body(turns, size) {
  const messages = [{ role: "user", content: "first user task" }];
  for (let i = 0; i < turns; i++) {
    messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + i, name: "Bash", input: { command: "echo " + i } }] });
    messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + i, content: toolText(size, "t" + i) }] });
  }
  messages.push({ role: "assistant", content: "all done" });
  return { model: "zhipu/glm-5.4", max_tokens: 1000, system: [{ type: "text", text: "sys" }], messages, tools: TOOLS.slice(), stream: true };
}
const ctxFor = (session) => ({ agent: "zcode", protocol: "anthropic", model: "zhipu/glm-5.4", session });
const send = (b, ctx, o, now) => runSummaryRequest({ body: b, ctx, o, protocol: "anthropic", pluginDir: PLUGIN_DIR, now });
// 请求体里所有的文本：text 块的 text、tool_result 的字符串 content（标签就加在这两处的前面）
const texts = (out) =>
  out.messages.flatMap((m) => (typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content)).map((c) => (c.type === "text" ? c.text : c.type === "tool_result" && typeof c.content === "string" ? c.content : null)).filter((t) => t !== null);
const tagsOf = (out) => texts(out).map((t) => (t.match(/^<acp [^>]*>(m\d+)<\/acp>/) || [])[1]).filter(Boolean);
/** 在一个请求体后面再接几轮工具往返（历史只追加：新用户消息 + 新的往返，轮次编号接着往下编） */
function extend(b, more, size) {
  b.messages.push({ role: "user", content: "please continue" });
  for (let i = 0; i < more; i++) {
    const n = (b.messages.length - 2) / 2;
    b.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "c" + n, name: "Bash", input: { command: "echo " + n } }] });
    b.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "c" + n, content: toolText(size, "t" + n) }] });
  }
  b.messages.push({ role: "assistant", content: "all done again" });
  return b;
}

test("认工具：compress 必须带上至少一个同前缀的同伴，孤立的 compress 或前缀不同都不算", () => {
  assert.equal(pickCompressTool({ compress: "X__compress", decompress: "X__decompress", search_context: null, acp_status: null }), "X__compress");
  assert.equal(pickCompressTool({ compress: "compress", decompress: null, search_context: null, acp_status: "acp_status" }), "compress");
  assert.equal(pickCompressTool({ compress: "X__compress", decompress: null, search_context: null, acp_status: null }), null, "孤立的 compress 可能是别的插件的压缩文件工具");
  assert.equal(pickCompressTool({ compress: "X__compress", decompress: "Y__decompress", search_context: null, acp_status: null }), null);
  assert.equal(pickCompressTool({ compress: null }), null);
});

test("会话标识：优先 ctx.session，其次 metadata.user_id 里的 session_id", () => {
  assert.equal(sessionKeyOfCtx({ session: "abc" }, {}), "abc");
  assert.equal(sessionKeyOfCtx({}, { metadata: { user_id: JSON.stringify({ session_id: "def", device_id: "d" }) } }), "def");
  assert.equal(sessionKeyOfCtx({}, { metadata: { user_id: "not json" } }), null);
  assert.equal(sessionKeyOfCtx({}, {}), null);
});

test("不走摘要模式的请求返回 null，什么也不写", () => {
  const dir = tmpDir();
  const o = options(dir);
  const ctx = ctxFor("s1");
  const noTools = body(3, 50);
  noTools.tools = [];
  assert.equal(send(noTools, ctx, o), null, "没有声明工具");
  const b = body(3, 50);
  assert.equal(send(b, ctxFor(undefined), o), null, "没有会话标识");
  assert.equal(send(b, ctx, resolveOptions({ summaries: false, sessionsDir: o.sessionsDir, kernelDir: o.kernelDir, archiveDir: o.archiveDir })), null, "被选项关掉");
  assert.equal(fs.existsSync(o.sessionsDir), false);
  assert.equal(runSummaryRequest({ body: b, ctx, o, protocol: "other", pluginDir: PLUGIN_DIR }), null, "不支持的协议不走摘要模式（chat / responses / gemini 见 gateway-protocols.test.js）");
});

test("第一个请求：system 末尾追加说明、消息带上 ref 标签、会话数据落盘、内核已发布", () => {
  const dir = tmpDir();
  const o = options(dir);
  const out = send(body(5, 100), ctxFor("s1"), o);
  assert.ok(out, "必须走了摘要模式");
  assert.equal(out.body.system.length, 2);
  assert.equal(out.body.system[0].text, "sys");
  assert.ok(out.body.system[1].text.includes(T("compress")), "说明里写的是工具的真实名字");
  // 首条用户消息固定不动（没有 ref）；工具调用不标标签；标签落在工具结果和正文上，按顺序编号
  assert.deepEqual(tagsOf(out.body).slice(0, 3), ["m00002", "m00004", "m00006"]);
  assert.ok(texts(out.body)[0].startsWith("first user task"), "首条用户消息原样在最前");
  assert.equal(out.info.generation, "new");
  assert.equal(out.info.nudge, null, "刚开始没有增长，不发 nudge");
  assert.equal(out.info.tokenCountSource, "estimate");
  const sdir = fileIn(o.sessionsDir, "s1");
  for (const name of ["state.json", "history.json", "messages.jsonl", "meta.json"]) assert.ok(fs.existsSync(fileIn(sdir, name)), name);
  const meta = JSON.parse(fs.readFileSync(fileIn(sdir, "meta.json"), "utf8"));
  assert.equal(meta.compressToolName, T("compress"));
  assert.equal(meta.limit, 500000);
  assert.equal(meta.config.growthFloor, 50000);
  assert.ok(fs.existsSync(fileIn(o.kernelDir, "current.json")), "内核已发布");
  // 没动过的请求体字段原样保留
  assert.equal(out.body.model, "zhipu/glm-5.4");
  assert.equal(out.body.stream, true);
  assert.deepEqual(out.body.tools, TOOLS);
});

test("第二个请求接着第一个的状态：ref 稳定、已见过的消息不重复落盘", () => {
  const dir = tmpDir();
  const o = options(dir);
  const ctx = ctxFor("s1");
  const a = send(body(5, 100), ctx, o);
  const size1 = fs.statSync(fileIn(o.sessionsDir, "s1", "messages.jsonl")).size;
  const b = send(extend(body(5, 100), 2, 100), ctx, o);
  assert.equal(b.info.generation, "continue");
  assert.deepEqual(tagsOf(b.body).slice(0, tagsOf(a.body).length), tagsOf(a.body), "旧消息的 ref 一个不变");
  assert.ok(tagsOf(b.body).length > tagsOf(a.body).length);
  const size2 = fs.statSync(fileIn(o.sessionsDir, "s1", "messages.jsonl")).size;
  assert.ok(size2 > size1);
});

test("响应的 usage 被记下来，下一次请求的触发判断以实测值为准", () => {
  const dir = tmpDir();
  const o = options(dir);
  const ctx = ctxFor("s1");
  assert.equal(recordUsage({ body: { usage: { input_tokens: 100, cache_read_input_tokens: 72000, cache_creation_input_tokens: 0, output_tokens: 50 } }, ctx, o, protocol: "anthropic" }), false, "会话还没建立时不记");
  send(body(5, 100), ctx, o);
  assert.equal(recordUsage({ body: { usage: { input_tokens: 100, cache_read_input_tokens: 72000, cache_creation_input_tokens: 0, output_tokens: 50 } }, ctx, o, protocol: "anthropic" }), true);
  const next = send(body(5, 100), ctx, o);
  assert.equal(next.info.tokenCountSource, "usage");
  assert.equal(next.info.contextTokens, 72150, "input（含缓存命中）+ output");
  assert.equal(next.info.growth, 0, "第一个实测读数把基线钉在这里");
  recordUsage({ body: { usage: { input_tokens: 200, cache_read_input_tokens: 94900, cache_creation_input_tokens: 0, output_tokens: 50 } }, ctx, o, protocol: "anthropic" });
  const grown = send(body(5, 100), ctx, o);
  assert.equal(grown.info.growth, 23000);
});

test("CCR 先于摘要：超长工具结果先换成占位符，消息库里存的也是占位符", () => {
  const dir = tmpDir();
  const o = options(dir);
  const b = body(60, 4000);
  const out = send(b, ctxFor("s1"), o);
  assert.ok(out.info.folded > 0, "应当折叠了超长工具结果");
  const results = out.body.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c) => c.type === "tool_result");
  const stub = results.find((c) => typeof c.content === "string" && c.content.includes("[switchman folded"));
  assert.ok(stub, "请求体里有占位符");
  assert.ok(stub.content.length < 1500);
  assert.ok(fs.readdirSync(o.archiveDir).length > 0, "原文已归档");
});

test("历史被重写（不是上次历史的续写）：旧会话作废，ref 从头编", () => {
  const dir = tmpDir();
  const o = options(dir);
  const ctx = ctxFor("s1");
  send(body(5, 100), ctx, o);
  // 宿主自己压缩过：开头换了一段全新的文字
  const rewritten = body(5, 100);
  rewritten.messages[0] = { role: "user", content: "a completely different conversation" };
  const out = send(rewritten, ctx, o);
  assert.equal(out.info.generation, "reset");
  // 工具调用不标标签，所以看到的是结果上的偶数号：ref 从头重编
  assert.deepEqual(tagsOf(out.body).slice(0, 2), ["m00002", "m00004"]);
});

test("到时机时 nudge 作为尾随的 user 消息追加，并写进日志行", () => {
  const dir = tmpDir();
  const o = options(dir);
  const ctx = ctxFor("s1");
  send(body(60, 1500), ctx, o);
  recordUsage({ body: { usage: { input_tokens: 80000, output_tokens: 0 } }, ctx, o, protocol: "anthropic" });
  send(body(60, 1500), ctx, o);
  recordUsage({ body: { usage: { input_tokens: 102500, output_tokens: 0 } }, ctx, o, protocol: "anthropic" });
  const out = send(body(60, 1500), ctx, o);
  assert.equal(out.info.nudge, 1);
  const last = out.body.messages[out.body.messages.length - 1];
  assert.equal(last.role, "user");
  const all = texts(out.body);
  assert.ok(all[all.length - 1].includes(T("compress")), "nudge 里写明工具名");
  assert.ok(all[all.length - 1].includes("Compressible ranges"));
  const line = formatSummaryLog(Object.assign(out.info, { ms: 12 }));
  assert.ok(line.includes("nudge T1") && line.includes("ctx 103K/500K"), line);
});

test("性能：两千多条消息的请求在半秒内处理完", () => {
  const dir = tmpDir();
  const o = options(dir);
  const t0 = performance.now();
  const out = send(body(1000, 60), ctxFor("big"), o);
  const ms = performance.now() - t0;
  assert.ok(out.info.messages > 2000, "消息数: " + out.info.messages);
  assert.ok(ms < 500, "耗时 " + ms.toFixed(0) + "ms");
});
