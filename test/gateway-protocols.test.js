// 网关侧每请求处理 × 四个协议的端到端测试：
// 首请求落盘 → 续聊（ref 稳定） → 响应 usage 记账 → 触发 nudge（及 lane 附注区分）
// → 模拟工具执行写入压缩块 → 下一请求折叠生效 → 历史重写时会话重置。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveOptions } from "../switchman.options.js";
import { resetSessionCaches } from "../switchman.session.js";
import { resetPublishState } from "../switchman.kernel-publish.js";
import { runSummaryRequest, recordUsage, formatSummaryLog } from "../switchman.gateway.js";
import { openSession, runCompress, SUMMARY_HEADER } from "../switchman.acp.index.js";
import { toCore } from "../switchman.acp.protocols.js";
import { render, texts, toolText, PROTOCOLS } from "./fixtures.js";
import { assertStillValid } from "./structure.js";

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
  chat: (input, output) => ({ usage: { prompt_tokens: input, completion_tokens: output, prompt_tokens_details: { cached_tokens: Math.floor(input * 0.8) } } }),
  responses: (input, output) => ({ usage: { input_tokens: input, output_tokens: output, input_tokens_details: { cached_tokens: Math.floor(input * 0.8) } } }),
  gemini: (input, output) => ({ usageMetadata: { promptTokenCount: input, candidatesTokenCount: output, cachedContentTokenCount: Math.floor(input * 0.8) } }),
};

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  resetSessionCaches();
  resetPublishState();
});
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}
function options() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-gw4-"));
  tmpDirs.push(d);
  return resolveOptions({ archiveDir: fileIn(d, "archive"), sessionsDir: fileIn(d, "sessions"), kernelDir: fileIn(d, "kernel") });
}
function makeScript(turns, size, head = "first user task") {
  const s = [{ user: head }];
  for (let i = 0; i < turns; i++) s.push({ tool: "Bash", input: { command: "echo " + i }, result: toolText(size, "t" + i) });
  s.push({ assistant: "all done" });
  return s;
}
const tagsOf = (out, protocol) => texts(out, protocol).map((t) => (t.match(/^<acp [^>]*>(m\d+)<\/acp>/) || [])[1]).filter(Boolean);

for (const protocol of PROTOCOLS) {
  test(`${protocol} 端到端：首请求 → 续聊 → usage 触发 nudge → 压缩生效 → 历史重写重置`, () => {
    const o = options();
    const ctx = { agent: "zcode", protocol, model: "zhipu/glm-5.4", session: "s_" + protocol };
    const send = (script) => runSummaryRequest({ body: render(script, protocol, { body: { tools: TOOLS[protocol] } }), ctx, o, protocol, pluginDir: PLUGIN_DIR });

    // 1. 首请求：建立会话，消息带 ref，viewMessages 是有效正数
    const script1 = makeScript(60, 1200);
    const r1 = send(script1);
    assert.ok(r1, protocol + " 必须走摘要模式");
    assert.equal(r1.info.generation, "new");
    assert.ok(r1.info.viewMessages > 0 && r1.info.messages > 100);
    assertStillValid(r1.body, protocol, render(script1, protocol, { body: { tools: TOOLS[protocol] } }));
    const tags1 = tagsOf(r1.body, protocol);
    assert.deepEqual(tags1.slice(0, 3), ["m00002", "m00004", "m00006"]);

    // 2. 续聊：历史末尾追加一轮，旧 ref 一个不变，再写 usage 建立实测基线
    const script2 = script1.concat([{ user: "more" }, { tool: "Bash", input: { command: "echo 60" }, result: toolText(1200, "t60") }]);
    const r2 = send(script2);
    assert.equal(r2.info.generation, "continue");
    assert.deepEqual(tagsOf(r2.body, protocol).slice(0, tags1.length), tags1, "续聊时旧 ref 稳定");
    assert.equal(recordUsage({ body: USAGE[protocol](80000, 100), ctx, o, protocol }), true);
    const anchored = send(script2);
    assert.equal(anchored.info.tokenCountSource, "usage");
    assert.equal(anchored.info.contextTokens, 80100);

    // 3. 用量增长达到 22.5K 门且 T1 ≥ 50K：触发强制 T1 nudge；只有 anthropic 附带 ANTHROPIC_LANE_NOTE
    assert.equal(recordUsage({ body: USAGE[protocol](103000, 100), ctx, o, protocol }), true);
    const nudged = send(script2);
    assert.equal(nudged.info.nudge, 1);
    assertStillValid(nudged.body, protocol, render(script2, protocol, { body: { tools: TOOLS[protocol] } }));
    const nudgeText = texts(nudged.body, protocol).find((t) => t.includes("MANDATORY COMPRESSION"));
    assert.ok(nudgeText && nudgeText.includes(T("compress")), "nudge 里写明工具名");
    assert.equal(nudgeText.includes("Never emit `<analysis>`"), protocol === "anthropic", "lane 附注只在 anthropic 出现");
    assert.ok(formatSummaryLog(nudged.info).includes("nudge T1"));

    // 4. 模拟 ZCode 插件执行 compress（全前沿追加折叠）：局部留尾被拒，覆盖完整前沿 m00001–m00124 生效
    const sdir = fileIn(o.sessionsDir, "s_" + protocol);
    const state = JSON.parse(fs.readFileSync(fileIn(sdir, "state.json"), "utf8"));
    const meta = JSON.parse(fs.readFileSync(fileIn(sdir, "meta.json"), "utf8"));
    const { cores } = toCore(protocol, render(script2, protocol, { body: { tools: TOOLS[protocol] } }));
    const sess = openSession({ state, messages: cores, config: meta.config, limit: meta.limit, compressToolName: meta.compressToolName });
    const partial = runCompress(sess, { content: "m00001–m00030 局部\n" + "S".repeat(300) }, { config: meta.config, compressToolName: meta.compressToolName, now: 1 });
    assert.equal(partial.ok, false, "默认 appendOnly 拒绝只折局部并留尾");
    const comp = runCompress(sess, { content: "m00001–m00124 阶段一\n" + "S".repeat(300) }, { config: meta.config, compressToolName: meta.compressToolName, now: 1 });
    assert.equal(comp.ok, true, comp.text);
    fs.writeFileSync(fileIn(sdir, "state.json"), JSON.stringify(comp.state));
    const afterFold = send(script2);
    assert.equal(afterFold.info.blocks, 1);
    assert.ok(afterFold.info.viewMessages < r2.info.viewMessages, "折叠后消息变少");
    assertStillValid(afterFold.body, protocol, render(script2, protocol, { body: { tools: TOOLS[protocol] } }));
    assert.ok(texts(afterFold.body, protocol).some((t) => t.startsWith(SUMMARY_HEADER + " — 阶段一\n")));
    assert.equal(texts(afterFold.body, protocol).some((t) => t.includes("t0 000001")), false, "被折掉的原文消失");

    // 5. 历史被重写：旧会话作废，ref 从头编
    const reset = send(makeScript(5, 100, "a completely different conversation"));
    assert.equal(reset.info.generation, "reset");
    assert.equal(reset.info.blocks, 0);
    assert.deepEqual(tagsOf(reset.body, protocol).slice(0, 2), ["m00002", "m00004"]);
  });
}
