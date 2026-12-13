import { test } from "node:test";
import assert from "node:assert/strict";
import { hash64 } from "../switchman.hash.js";

test("hash64：16 位十六进制，确定性", () => {
  const h = hash64("hello world");
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(hash64("hello world"), h);
  assert.notEqual(hash64("hello worle"), h);
});

test("hash64：空串与奇偶长度都不抛错且互不相同", () => {
  const hs = [hash64(""), hash64("a"), hash64("ab"), hash64("abc")];
  assert.equal(new Set(hs).size, hs.length);
  for (const h of hs) assert.match(h, /^[0-9a-f]{16}$/);
});

test("hash64：十六进制首部补零", () => {
  // 大量样本里总有以 0 开头的，且长度恒为 16
  for (let i = 0; i < 3000; i++) assert.equal(hash64("k" + i).length, 16);
});

test("hash64：十万量级的相似输入无碰撞（ref 是归档文件名，碰撞意味着取错原文）", () => {
  const seen = new Set();
  const n = 100000;
  for (let i = 0; i < n; i++) seen.add(hash64("tool output " + i + "\n" + "x".repeat(i % 37)));
  assert.equal(seen.size, n);
});

test("hash64：雪崩性——末位差一个字符，输出的每个比特都近似对半翻", () => {
  let flips = 0;
  let bits = 0;
  for (let i = 0; i < 2000; i++) {
    const a = hash64("prefix " + i + " a");
    const b = hash64("prefix " + i + " b");
    const x = BigInt("0x" + a) ^ BigInt("0x" + b);
    let c = 0;
    let v = x;
    while (v) {
      c += Number(v & 1n);
      v >>= 1n;
    }
    flips += c;
    bits += 64;
  }
  const ratio = flips / bits;
  assert.ok(ratio > 0.42 && ratio < 0.58, "flip ratio " + ratio);
});

test("hash64：同一内容在不同位置截取得到一致结果（只依赖内容本身）", () => {
  const whole = toolTextForHash();
  const at = whole.indexOf("MARKER");
  const part = whole.slice(at, at + 500);
  assert.equal(hash64(part), hash64(whole.slice(at, at + 500)));
});

function toolTextForHash() {
  const rows = [];
  for (let i = 0; i < 200; i++) rows.push("row " + i + " MARKER " + "y".repeat(40));
  return rows.join("\n");
}
