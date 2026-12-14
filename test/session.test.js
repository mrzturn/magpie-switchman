// 会话存储与内核发布（真实文件系统，临时目录）。
// 会话存储是网关与 ZCode 插件之间的交接点：插件执行 compress 时读到的必须和网关上一请求写下的完全一致。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveSessionsDir, sessionKeyOf, loadSession, saveSession, saveUsage, compareHistory, extendsHistory, resetSession, collectSessionGarbage, resetSessionCaches } from "../switchman.session.js";
import { ensureKernelPublished, resolveKernelRoot, resetPublishState, kernelFiles } from "../switchman.kernel-publish.js";

const PLUGIN_DIR = path.resolve(new URL("..", import.meta.url).pathname);
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  resetSessionCaches();
  resetPublishState();
});
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-sess-"));
  tmpDirs.push(d);
  return d;
}
/** 只在临时目录里拼路径，并校验结果没有越出该目录 */
function fileIn(root, ...parts) {
  const p = path.resolve(root, ...parts);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error("path escapes temp dir");
  return p;
}
const core = (i, role, contentType, text) => ({ id: "h_" + String(i).padStart(16, "0"), role, contentType, text, toolName: contentType === "tool-result" ? "Bash" : undefined, toolCallId: contentType === "tool-call" ? "c" + i : undefined });
const stateOf = (n) => ({ v: 1, blocks: [], messageRefs: { byRaw: {}, byRef: {} }, tokenSnapshot: {}, nudge: { lastPerMessageNudgeTokens: n }, stats: { tokensCompressed: 0, compressionCount: 0 }, usage: null, meta: {}, nextBlockId: 1 });

test("会话标识：安全的原样使用，其余一律换成哈希目录名", () => {
  assert.equal(sessionKeyOf("263ca464-5acc-4997-873f-b7ee3cac3346"), "263ca464-5acc-4997-873f-b7ee3cac3346");
  assert.equal(sessionKeyOf("sess_abc-123"), "sess_abc-123");
  assert.equal(sessionKeyOf(""), null);
  assert.equal(sessionKeyOf(undefined), null);
  const evil = sessionKeyOf("../../etc/passwd");
  assert.ok(/^s_[0-9a-f]{16}$/.test(evil), evil);
  assert.equal(sessionKeyOf(".hidden"), "s_" + sessionKeyOf(".hidden").slice(2));
});

test("会话数据目录：没配时与归档目录并列，配了就用配的", () => {
  assert.equal(resolveSessionsDir("", "/x/y/archive"), "/x/y/sessions");
  assert.equal(resolveSessionsDir("/data/s", "/x/y/archive"), "/data/s");
  assert.ok(resolveSessionsDir("", "~/.config/magpie/switchman/archive").startsWith(os.homedir()));
  assert.equal(resolveKernelRoot("", "/x/y/archive"), "/x/y/kernel");
});

test("会话存储：保存后能原样读回状态、消息顺序、元信息与 usage", () => {
  const root = fileIn(tmpDir(), "sessions");
  const cores = [core(1, "user", "text", "hello"), core(2, "assistant", "tool-call", "{}"), core(3, "user", "tool-result", "out")];
  assert.equal(loadSession(root, "s1"), null, "还没保存过");
  saveSession(root, "s1", { state: stateOf(10), cores, meta: { limit: 500000 } });
  saveUsage(fileIn(root, "s1"), { input: 120, output: 30 });
  const sess = loadSession(root, "s1");
  assert.equal(sess.state.nudge.lastPerMessageNudgeTokens, 10);
  assert.deepEqual(sess.messages, cores);
  assert.deepEqual(sess.order, cores.map((c) => c.id));
  assert.deepEqual(sess.usage, { input: 120, output: 30, at: sess.usage.at });
  assert.deepEqual(sess.meta, { limit: 500000 });
  // 0600：这里存的是对话原文
  assert.equal(fs.statSync(fileIn(root, "s1", "messages.jsonl")).mode & 0o777, 0o600);
});

test("会话存储：只追加新消息，旧消息不被改写；缓存只读文件尾", () => {
  const root = fileIn(tmpDir(), "sessions");
  const first = [core(1, "user", "text", "a"), core(2, "assistant", "text", "b")];
  saveSession(root, "s1", { state: stateOf(1), cores: first });
  const size1 = fs.statSync(fileIn(root, "s1", "messages.jsonl")).size;
  const second = first.concat([core(3, "user", "text", "c")]);
  saveSession(root, "s1", { state: stateOf(2), cores: second });
  const size2 = fs.statSync(fileIn(root, "s1", "messages.jsonl")).size;
  const third = second.concat([core(4, "assistant", "text", "d")]);
  saveSession(root, "s1", { state: stateOf(3), cores: third });
  const lines = fs.readFileSync(fileIn(root, "s1", "messages.jsonl"), "utf8").split("\n").filter((l) => l !== "");
  assert.deepEqual(lines.map((l) => JSON.parse(l).id), first.concat(third.slice(2)).map((c) => c.id));
  assert.ok(size2 > size1);
  assert.deepEqual(loadSession(root, "s1").messages, third);
});

test("历史续写判定：纯追加、插入提醒与容忍零星缺失算续写；根替换与大段回退算重置", () => {
  assert.equal(compareHistory([], ["a"]), "extend");
  assert.equal(compareHistory(["a"], ["a", "b"]), "extend");
  assert.equal(compareHistory(["a", "b"], ["a", "b"]), "extend");
  assert.equal(compareHistory(["a", "b"], ["a", "x", "b"]), "extend", "中间插入系统提醒仍算续写");
  assert.equal(extendsHistory(["a", "b"], ["a"]), false, "极短历史变短不算续写");
  assert.equal(compareHistory(["a", "b", "c", "d", "e"], ["x", "b", "c", "d", "e"]), "reset", "会话根被替换必须重置");
  // 模拟 12 条主历史里辅助请求少了 2 条中间 reminder、末尾多了 3 条辅助消息
  const main = Array.from({ length: 12 }, (_, i) => "m" + i);
  const aux = [main[0], main[1], main[2], main[3], ...main.slice(5, 11), "aux1", "aux2", "aux3"];
  assert.equal(compareHistory(main, aux), "tolerated");
  assert.equal(extendsHistory(main, aux), true);
  // 模拟宿主自压缩（20 条只剩 2 条）与大段回退（20 条丢 8 条）→ 必须重置
  const long = Array.from({ length: 20 }, (_, i) => "h" + i);
  assert.equal(compareHistory(long, [long[0], "summary"]), "reset");
  assert.equal(compareHistory(long, long.slice(0, 12)), "reset");
});

test("会话存储：重置后目录消失，下一次按新会话读不到任何旧状态", () => {
  const root = fileIn(tmpDir(), "sessions");
  saveSession(root, "s1", { state: stateOf(5), cores: [core(1, "user", "text", "a")] });
  resetSession(fileIn(root, "s1"));
  assert.equal(loadSession(root, "s1"), null);
  assert.equal(fs.existsSync(fileIn(root, "s1")), false);
});

test("会话存储：过期清理只删长期不活动的会话目录", () => {
  const root = fileIn(tmpDir(), "sessions");
  saveSession(root, "old", { state: stateOf(1), cores: [core(1, "user", "text", "a")] });
  saveSession(root, "new", { state: stateOf(1), cores: [core(2, "user", "text", "b")] });
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(fileIn(root, "old"), old, old);
  const now = Date.now();
  assert.equal(collectSessionGarbage(root, 7, now), 1);
  assert.equal(fs.existsSync(fileIn(root, "old")), false);
  assert.equal(fs.existsSync(fileIn(root, "new")), true);
  // 10 分钟内不重复扫
  assert.equal(collectSessionGarbage(root, 7, now + 1000), 0);
});

test("内核发布：发布到指纹目录、写 current.json，内容与插件目录一致，可被动态加载", async () => {
  const root = fileIn(tmpDir(), "kernel");
  const a = ensureKernelPublished(PLUGIN_DIR, root, 1000);
  assert.ok(a && /^[0-9a-f]{16}$/.test(a.fingerprint), JSON.stringify(a));
  assert.ok(a.dir.startsWith(root + path.sep));
  const current = JSON.parse(fs.readFileSync(fileIn(root, "current.json"), "utf8"));
  assert.equal(current.fingerprint, a.fingerprint);
  assert.deepEqual(current.files, kernelFiles(PLUGIN_DIR));
  // 发布目录自带 ESM 声明：否则插件每次动态导入内核都会报 MODULE_TYPELESS_PACKAGE_JSON 警告
  assert.equal(fs.readFileSync(fileIn(a.dir, "package.json"), "utf8"), '{"type":"module","private":true}\n');
  for (const name of current.files) {
    assert.ok(/^switchman\.(acp\.[a-z]+|tokens|hash|options|stub)\.js$/.test(name), "只发布内核及其依赖: " + name);
    assert.equal(fs.readFileSync(fileIn(a.dir, name), "utf8"), fs.readFileSync(fileIn(PLUGIN_DIR, name), "utf8"), name);
  }
  const mod = await import(new URL("file://" + fileIn(a.dir, "switchman.acp.index.js")).href);
  assert.equal(typeof mod.processTurn, "function");
  assert.equal(typeof mod.applyCompression, "function");
});

test("内核发布：指纹没变就不重复发布；文件变了才出新版本，旧版本保留若干个", () => {
  const root = fileIn(tmpDir(), "kernel");
  const fake = fileIn(tmpDir(), "plugin");
  // 用一个临时的假插件目录：可以随意改文件而不动真实源码
  fs.mkdirSync(fake, { recursive: true });
  for (const name of ["switchman.acp.index.js", "switchman.acp.other.js", "switchman.hash.js", "switchman.tokens.js", "switchman.options.js", "README.md", "evil.sh"]) {
    fs.writeFileSync(fileIn(fake, name), "export const v = 1;\n");
  }
  const a = ensureKernelPublished(fake, root, 100000);
  assert.ok(a.dir.startsWith(root + path.sep), "发布目录必须在指定的根目录下: " + a.dir);
  assert.deepEqual(kernelFiles(fake), ["switchman.acp.index.js", "switchman.acp.other.js", "switchman.hash.js", "switchman.options.js", "switchman.tokens.js"]);
  assert.equal(fs.existsSync(fileIn(a.dir, "README.md")), false);
  assert.equal(fs.existsSync(fileIn(a.dir, "evil.sh")), false);
  // 指纹未变：返回同一个目录，不多出文件
  assert.equal(ensureKernelPublished(fake, root, 104000).dir, a.dir);
  assert.deepEqual(fs.readdirSync(root).sort(), [a.fingerprint, "current.json"].sort());
  // 改一个文件：新的指纹、新的目录
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(fileIn(fake, "switchman.acp.index.js"), later, later);
  fs.writeFileSync(fileIn(fake, "switchman.acp.index.js"), "export const v = 2;\n");
  const b = ensureKernelPublished(fake, root, 110000);
  assert.notEqual(b.fingerprint, a.fingerprint);
  assert.ok(b.dir.startsWith(root + path.sep));
  assert.equal(fs.readFileSync(fileIn(b.dir, "switchman.acp.index.js"), "utf8"), "export const v = 2;\n");
  assert.equal(JSON.parse(fs.readFileSync(fileIn(root, "current.json"), "utf8")).fingerprint, b.fingerprint);
  assert.equal(fs.existsSync(fileIn(a.dir, "switchman.acp.index.js")), true, "旧版本目录保留");
  // 换了插件目录或发布目录：不能命中上一个目录的缓存
  const otherRoot = fileIn(tmpDir(), "kernel");
  const c = ensureKernelPublished(fake, otherRoot, 110500);
  assert.equal(c.fingerprint, b.fingerprint);
  assert.ok(c.dir.startsWith(otherRoot + path.sep), "新目录下重新发布: " + c.dir);
});
