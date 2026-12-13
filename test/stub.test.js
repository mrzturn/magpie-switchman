import { test } from "node:test";
import assert from "node:assert/strict";
import {
  STUB_MARK,
  isStub,
  countLines,
  renderStub,
  commandPreview,
  commandPreviewFromJson,
  archivePathFor,
} from "../switchman.stub.js";

const base = {
  what: "tool result Bash",
  cmd: "npm run build",
  tokens: 4213,
  ref: "3f9a1c2e7b41d905",
  text: ["$ npm run build", "", "chunk 'main' build", "warn something", "ok 1", "ok 2", "done"].join("\n"),
  archive: "/archive/3f/3f9a1c2e7b41d905.txt",
  head: 2,
  tail: 3,
  maxChars: 120,
};

test("renderStub：确定性——同一输入逐字节相同，没有时间戳或随机数", () => {
  const a = renderStub(base);
  for (let i = 0; i < 5; i++) assert.deepEqual(renderStub(base), a);
});

test("renderStub：首行说明是什么、多大、多少行、ref 与命令", () => {
  const first = renderStub(base).text.split("\n")[0];
  assert.ok(
    first.startsWith(STUB_MARK + " · tool result Bash · ~4,213 tok · 7 lines · ref 3f9a1c2e7b41d905 · cmd: npm run build"),
    first,
  );
});

test("renderStub：保留前几个非空行与后几个非空行，中间标出折了多少行", () => {
  const lines = renderStub(base).text.split("\n");
  assert.deepEqual(lines.slice(1, 3), ["$ npm run build", "chunk 'main' build"]);
  assert.equal(lines[3], "[switchman: 2 lines folded — not shown here; never write this marker yourself]");
  assert.deepEqual(lines.slice(4, 7), ["ok 1", "ok 2", "done"]);
  assert.ok(lines[7].startsWith("[full text: /archive/3f/3f9a1c2e7b41d905.txt"));
});

test("renderStub：中段标记不写成通用的省略写法，免得模型写长文件时照着省略", () => {
  const text = renderStub(Object.assign({}, base, { head: 1, tail: 1 })).text;
  assert.ok(!text.includes("lines omitted"), text);
  assert.ok(!/\[…\s*\d+ lines/.test(text), text);
});

test("renderStub：没有归档路径时不带 full text 行", () => {
  const text = renderStub(Object.assign({}, base, { archive: null })).text;
  assert.ok(!text.includes("[full text:"));
});

test("renderStub：归档路径是 ~ 写法时提示它是 home 目录，绝对路径不多加字", () => {
  const last = (archive) => renderStub(Object.assign({}, base, { archive })).text.split("\n").pop();
  assert.equal(
    last("~/.config/magpie/switchman/archive/3f/3f9a1c2e7b41d905.txt"),
    "[full text: ~/.config/magpie/switchman/archive/3f/3f9a1c2e7b41d905.txt — read it with your file tools to recover the original (~ is the home directory)]",
  );
  assert.equal(
    last("/archive/3f/3f9a1c2e7b41d905.txt"),
    "[full text: /archive/3f/3f9a1c2e7b41d905.txt — read it with your file tools to recover the original]",
  );
});

test("renderStub：行数不超过首尾配额时全部显示，没有省略标记", () => {
  const lines = renderStub(Object.assign({}, base, { text: "a\nb\nc\nd\ne" })).text.split("\n");
  assert.deepEqual(lines.slice(1, 6), ["a", "b", "c", "d", "e"]);
  assert.ok(!lines.some((l) => l.includes("omitted")));
});

test("renderStub：超长行截到限宽并加省略号，不在代理对中间下刀", () => {
  const text = renderStub(Object.assign({}, base, { text: "😀".repeat(300), tail: 0 })).text;
  const preview = text.split("\n")[1];
  assert.ok(preview.length <= 120);
  assert.ok(preview.endsWith("…"));
  // 截断后不应出现孤立的代理码元
  for (let i = 0; i < preview.length; i++) {
    const c = preview.charCodeAt(i);
    const next = i + 1 < preview.length ? preview.charCodeAt(i + 1) : 0;
    if (c >= 0xd800 && c <= 0xdbff) assert.ok(next >= 0xdc00 && next <= 0xdfff, "孤立的高代理在位置 " + i);
  }
});

test("renderStub：行内连续空白压成一个空格，缩进被去掉", () => {
  const text = renderStub(Object.assign({}, base, { text: "    indented     line  with   spaces\nnext" })).text;
  assert.ok(text.includes("\nindented line with spaces\n"), JSON.stringify(text));
});

test("isStub：识别自己产出的桩，普通文本不算", () => {
  assert.ok(isStub(renderStub(base).text));
  assert.ok(!isStub("some tool output"));
  assert.ok(!isStub(""));
  assert.ok(!isStub(undefined));
  assert.ok(!isStub("prefix " + STUB_MARK));
});

test("countLines", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("a"), 1);
  assert.equal(countLines("a\nb"), 2);
  assert.equal(countLines("a\nb\n"), 2);
  assert.equal(countLines("a\r\nb\r\n"), 2);
});

test("commandPreview：按优先级取键，压成单行并截断", () => {
  assert.equal(commandPreview({ file_path: "/a", command: "ls -la" }), "ls -la");
  assert.equal(commandPreview({ pattern: "foo", file_path: "/a" }), "foo");
  assert.equal(commandPreview({ content: "ignore", path: "/a/b" }), "/a/b");
  assert.equal(commandPreview({ x: 1 }), "");
  assert.equal(commandPreview(null), "");
  assert.equal(commandPreview("not an object"), "");
  assert.equal(commandPreview({ command: "  a\n  b\t c  " }), "a b c");
  assert.ok(commandPreview({ command: "x".repeat(500) }).length <= 100);
});

test("commandPreviewFromJson：不解析整串，只在开头一小段里找键", () => {
  const args = JSON.stringify({ file_path: "/tmp/a.txt", content: "x".repeat(5000), command: "late" });
  assert.equal(commandPreviewFromJson(args), "/tmp/a.txt");
  assert.equal(commandPreviewFromJson('{"command":"npm \\"run\\" build\\nnext"}'), 'npm "run" build next');
  assert.equal(commandPreviewFromJson('{"other":1}'), "");
  assert.equal(commandPreviewFromJson(""), "");
  assert.equal(commandPreviewFromJson(null), "");
  // 键在 4096 字符之后：不去找（参数很大时省掉整串解析）
  assert.equal(commandPreviewFromJson('{"pad":"' + "x".repeat(5000) + '","command":"late"}'), "");
});

test("archivePathFor：按 ref 前两位分片，目录末尾斜杠不影响结果", () => {
  assert.equal(archivePathFor("/a/b", "0123456789abcdef"), "/a/b/01/0123456789abcdef.txt");
  assert.equal(archivePathFor("/a/b/", "0123456789abcdef"), "/a/b/01/0123456789abcdef.txt");
  assert.equal(archivePathFor("~/.config/x", "ffeeddccbbaa9988"), "~/.config/x/ff/ffeeddccbbaa9988.txt");
});

test("renderStub：返回的 token 估算为正且远小于一段大原文", () => {
  const big = [];
  for (let i = 0; i < 2000; i++) big.push("line " + i + " " + "z".repeat(70));
  const stub = renderStub(Object.assign({}, base, { text: big.join("\n") }));
  assert.ok(stub.tokens > 20 && stub.tokens < 400, "stub tokens " + stub.tokens);
});
