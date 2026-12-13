import { test } from "node:test";
import assert from "node:assert/strict";
import { estimateTokens, estimateValue, looksLikeMedia, mediaTokens, WEIGHT } from "../switchman.tokens.js";

test("estimateTokens：空串与非字符串为 0", () => {
  assert.equal(estimateTokens("", "text"), 0);
  assert.equal(estimateTokens(undefined, "text"), 0);
  assert.equal(estimateTokens(null, "text"), 0);
});

test("estimateTokens：确定性（同一文本同一类别永远同一结果）", () => {
  const s = "const a = 1;\n".repeat(500) + "中文内容".repeat(200);
  for (let i = 0; i < 5; i++) assert.equal(estimateTokens(s, "tool"), estimateTokens(s, "tool"));
});

test("estimateTokens：CJK 比等长英文的 token 多得多", () => {
  const en = "abcdefghij".repeat(200); // 2000 码元
  const zh = "中文测试文本内容".repeat(250); // 2000 码元
  assert.equal(en.length, zh.length);
  assert.ok(estimateTokens(zh, "text") > estimateTokens(en, "text") * 2.5);
});

test("estimateTokens：工具输出按比正文更密的口径估", () => {
  const s = toolLike(5000);
  assert.ok(estimateTokens(s, "tool") > estimateTokens(s, "text"));
  assert.ok(estimateTokens(s, "tool") < estimateTokens(s, "thinking") * 1.3);
  // 未知类别退回正文口径
  assert.equal(estimateTokens(s, "nonsense"), estimateTokens(s, "text"));
});

test("estimateTokens：长文本的采样估计与全量扫描在同一量级", () => {
  // 三种文本各造一段长文：采样估计应落在全量扫描的 ±25% 以内
  for (const s of [toolLike(40000), "中文".repeat(8000), ("line of text\n").repeat(4000)]) {
    const sampled = estimateTokens(s, "tool");
    // 全量：把文本切成 ≤1024 的片段分别估再相加
    let full = 0;
    for (let i = 0; i < s.length; i += 1000) full += estimateTokens(s.slice(i, i + 1000), "tool");
    const ratio = sampled / full;
    assert.ok(ratio > 0.75 && ratio < 1.25, "sampled/full = " + ratio.toFixed(3));
  }
});

test("estimateTokens：不把代理对（emoji 等）当成密集字符", () => {
  const emoji = "😀".repeat(1000);
  const en = "ab".repeat(1000);
  assert.ok(Math.abs(estimateTokens(emoji, "text") - estimateTokens(en, "text")) <= 2);
});

test("looksLikeMedia / mediaTokens", () => {
  assert.equal(looksLikeMedia("short"), false);
  assert.equal(looksLikeMedia("a".repeat(3000)), true);
  assert.equal(looksLikeMedia("data:image/png;base64," + "A".repeat(3000)), true);
  // 含空格或标点的长文本不是媒体
  assert.equal(looksLikeMedia("let x = 1; ".repeat(300)), false);
  assert.equal(looksLikeMedia("data:image/png;base64,short"), false);
  assert.equal(mediaTokens(1000), 200);
  assert.equal(mediaTokens(100000000), 1600);
});

test("estimateValue：结构与类别", () => {
  assert.ok(estimateValue({ a: "x" }, "text") > 0);
  assert.ok(estimateValue(12, "text") > 0);
  assert.ok(estimateValue(true, "text") > 0);
  assert.equal(estimateValue(undefined, "text"), 4 * 0.1);
  // 签名类字段不计 token
  const withSig = { type: "thinking", thinking: "t".repeat(3000), signature: "s".repeat(4000) };
  const noSig = { type: "thinking", thinking: "t".repeat(3000) };
  assert.equal(Math.round(estimateValue(withSig, "text")), Math.round(estimateValue(noSig, "text")));
  // base64 媒体按媒体估，而不是按文本估
  const media = { type: "image", source: { data: "A".repeat(200000) } };
  assert.ok(estimateValue(media, "text") <= 1600 + 20);
  // thinking 键的值按思考文本的密度估（比工具输出略低）
  const think = { thinking: toolLike(5000) };
  assert.ok(Math.round(estimateValue(think, "tool")) < Math.round(estimateValue({ other: toolLike(5000) }, "tool")));
});

function toolLike(want) {
  const width = 78;
  const count = Math.ceil(want / 24);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const head = "line " + String(i + 1).padStart(6, "0") + " ";
    rows.push(head + "x".repeat(width - head.length));
  }
  return rows.join("\n");
}
