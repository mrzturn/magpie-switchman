// 摘要压缩 × 四个协议（一）：认出工具声明、没动过的请求体逐字节不变、四种 usage 形状。
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveAcpConfig, initialAcpState, processTurn } from "../switchman.acp.index.js";
import { acpToolsOf, toCore, applyViewOf, usageOf, supportsProtocol, SUMMARY_PROTOCOLS } from "../switchman.acp.protocols.js";
import { render, PROTOCOLS } from "./fixtures.js";

const LIMIT = 500000;
const T = (n) => "mcp__plugin_switchman_switchman-zcode__" + n;
const NAMES = ["compress", "decompress", "search_context", "acp_status"];
/** 各协议声明工具的写法各不相同 */
const TOOLS = {
  anthropic: NAMES.map((n) => ({ name: T(n), description: n, input_schema: { type: "object" } })),
  chat: NAMES.map((n) => ({ type: "function", function: { name: T(n), description: n, parameters: { type: "object" } } })),
  responses: NAMES.map((n) => ({ type: "function", name: T(n), description: n, parameters: { type: "object" } })),
  gemini: [{ functionDeclarations: NAMES.map((n) => ({ name: T(n), description: n })) }],
};
const script = [{ user: "first user task" }];
for (let i = 0; i < 8; i++) script.push({ tool: "Bash", input: { command: "echo " + i }, result: "tool output number " + i + " " + "x".repeat(400) });
script.push({ user: "latest question" });
const bodyOf = (protocol) => render(script, protocol, { body: { tools: TOOLS[protocol] } });

test("四个协议都支持摘要压缩", () => {
  assert.deepEqual(SUMMARY_PROTOCOLS, ["anthropic", "chat", "responses", "gemini"]);
  for (const p of PROTOCOLS) assert.equal(supportsProtocol(p), true, p);
  assert.equal(supportsProtocol("other"), false);
  assert.deepEqual(acpToolsOf("other", {}), { compress: null, decompress: null, search_context: null, acp_status: null });
});

for (const protocol of PROTOCOLS) {
  test(`${protocol}：从各协议自己的工具声明里认出这四个工具`, () => {
    const found = acpToolsOf(protocol, bodyOf(protocol));
    assert.equal(found.compress, T("compress"), "compress");
    assert.equal(found.decompress, T("decompress"), "decompress");
    assert.equal(found.search_context, T("search_context"), "search_context");
    assert.equal(found.acp_status, T("acp_status"), "acp_status");
    // 没有声明这些工具的请求：全部为 null
    const plain = render(script, protocol);
    assert.equal(acpToolsOf(protocol, plain).compress, null);
  });

  test(`${protocol}：没有折叠、不带标签时，写回的请求体与原请求体逐字节相同`, () => {
    const b = bodyOf(protocol);
    const before = JSON.stringify(b);
    const { cores, slots } = toCore(protocol, b);
    assert.ok(cores.length > 10, "核心消息数: " + cores.length);
    const flat = resolveAcpConfig({ injectRefs: false });
    const r = processTurn({ messages: cores, state: initialAcpState(), config: flat, limit: LIMIT, tokenCount: 5000, tokenCountSource: "usage", compressToolName: T("compress"), injectNudge: false });
    const out = applyViewOf(protocol, b, cores, slots, r.view, {});
    assert.equal(JSON.stringify(out), before);
    assert.equal(JSON.stringify(b), before, "不改动传入的请求体");
  });
}

test("四种协议的 usage 都归一成 { input, output }，缓存命中不重复计入", () => {
  assert.deepEqual(usageOf("anthropic", { usage: { input_tokens: 100, cache_read_input_tokens: 72000, cache_creation_input_tokens: 800, output_tokens: 50 } }), { input: 72900, output: 50 });
  assert.deepEqual(usageOf("chat", { usage: { prompt_tokens: 72100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 70000 } } }), { input: 72100, output: 50 });
  assert.deepEqual(usageOf("responses", { usage: { input_tokens: 72100, output_tokens: 50, input_tokens_details: { cached_tokens: 70000 } } }), { input: 72100, output: 50 });
  assert.deepEqual(usageOf("gemini", { usageMetadata: { promptTokenCount: 72100, candidatesTokenCount: 50, cachedContentTokenCount: 70000 } }), { input: 72100, output: 50 });
  assert.equal(usageOf("chat", {}), null);
  assert.equal(usageOf("chat", { usage: { prompt_tokens: 0 } }), null);
});
