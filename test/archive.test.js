// 归档与 Bun 钩子：把即将被折叠的原文按 ref 落盘，文件内容与中间件写进桩里的路径严格对应。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onRequest as hook } from "../switchman.hooks.js";
import { resolveArchiveDir, archiveText, collectGarbage, maybeCollectGarbage } from "../switchman.archive.js";
import { resolveOptions } from "../switchman.options.js";
import { planRequest } from "../switchman.plan.js";
import { onRequest as middleware } from "../switchman.middleware.js";
import { render, toolText, texts, PROTOCOLS } from "./fixtures.js";

const REF = "0123456789abcdef";
const DAY = 24 * 60 * 60 * 1000;

// 本文件建过的临时目录：全部测试结束后统一删掉，不在系统临时目录里留垃圾
const tmpDirs = [];
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-test-"));
  tmpDirs.push(dir);
  return dir;
}

/** 测试目录下的一个路径：生成后校验它没有越出该目录，测试里的文件读写一律走这里 */
function under(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error("测试路径越出了临时目录");
  return target;
}

test("resolveArchiveDir：展开 ~，其余原样", () => {
  assert.equal(resolveArchiveDir("~"), os.homedir());
  assert.equal(resolveArchiveDir("~/.config/x"), path.join(os.homedir(), ".config/x"));
  assert.equal(resolveArchiveDir("/abs/dir"), "/abs/dir");
  assert.equal(resolveArchiveDir(""), "");
});

test("archiveText：写入、幂等、权限、内容逐字节一致", () => {
  const root = tmpDir();
  const text = "第一行\nline 2 with \"quotes\" and \\ backslash\n😀\n";
  assert.equal(archiveText(root, REF, text), true);
  const file = under(root, "01", REF + ".txt");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  // 同一个 ref 再写：文件已存在，不重写
  assert.equal(archiveText(root, REF, text), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "归档是对话原文，只给当前用户读写");
  assert.equal(fs.statSync(under(root, "01")).mode & 0o777, 0o700);
  // 不留临时文件
  assert.deepEqual(fs.readdirSync(under(root, "01")), [REF + ".txt"]);
  // 另一个 ref 落在另一个分片
  assert.equal(archiveText(root, "ffeeddccbbaa9988", "other"), true);
  assert.equal(fs.readdirSync(under(root)).length, 2);
  for (const name of fs.readdirSync(under(root, "ff"))) assert.ok(!name.endsWith(".tmp"), name);
});

test("archiveText：已存在的归档再次被引用时刷新修改时间——仍在被引用的原文不会因「首次归档太早」被清理", () => {
  const root = tmpDir();
  const now = Date.now();
  const file = under(root, "01", REF + ".txt");
  archiveText(root, REF, "x");
  const old = new Date(now - 40 * DAY);
  fs.utimesSync(file, old, old);
  // 另一个会话又遇到同一段原文：文件不重写，但修改时间被刷新到最近
  assert.equal(archiveText(root, REF, "x"), false);
  assert.ok(fs.statSync(file).mtimeMs > now - 60 * 1000, "修改时间应被刷新");
  assert.equal(fs.readFileSync(file, "utf8"), "x");
  // 一天内再引用不重复刷新：把时间拨回 1 小时前，再引用一次应保持不变
  const hourAgo = new Date(now - 60 * 60 * 1000);
  fs.utimesSync(file, hourAgo, hourAgo);
  archiveText(root, REF, "x");
  assert.equal(Math.round(fs.statSync(file).mtimeMs / 1000), Math.round(hourAgo.getTime() / 1000));
  // 于是按 30 天保留期清理时它还在；没人引用的那个才会被删
  archiveText(root, "0200000000000001", "orphan");
  const t = new Date(now - 40 * DAY);
  fs.utimesSync(under(root, "02", "0200000000000001.txt"), t, t);
  assert.equal(collectGarbage(root, 30, now), 1);
  assert.deepEqual(fs.readdirSync(under(root, "01")), [REF + ".txt"]);
  assert.deepEqual(fs.readdirSync(under(root, "02")), []);
});

test("archiveText：ref 不是 16 位十六进制就拒绝——ref 会被拼进文件路径，只放行这一种形态", () => {
  const root = tmpDir();
  // 在运行时拼出「向上跳目录」形态的载荷：这里只是在造非法输入
  const up = "..";
  const slash = "/";
  const climb = [up, up, "etc", "passwd"].join(slash);
  const badRefs = [
    "",
    up + slash + "escape",
    "0123456789abcde",
    "0123456789abcdef0",
    "0123456789abcdeZ",
    climb,
    REF + slash + up + slash + up + slash + "x",
    REF + ".txt",
    "  " + REF,
    null,
    undefined,
    123,
  ];
  for (const bad of badRefs) {
    assert.throws(() => archiveText(root, bad, "x"), /bad ref/, String(bad));
  }
  assert.deepEqual(fs.readdirSync(under(root)), [], "非法 ref 不应产生任何文件");
  // 合法 ref 写出的文件落在根目录之内
  const guarded = tmpDir();
  archiveText(guarded, "ab00000000000000", "ok");
  assert.deepEqual(fs.readdirSync(under(guarded)), ["ab"]);
  assert.deepEqual(fs.readdirSync(under(guarded, "ab")), ["ab00000000000000.txt"]);
});

test("archiveText：目标位置写不进去时抛错，由钩子吞掉（归档是尽力而为）", () => {
  // 用一个普通文件挡住分片目录的位置
  const root = tmpDir();
  fs.writeFileSync(under(root, "01"), "not a directory");
  assert.throws(() => archiveText(root, REF, "x"));
  assert.equal(fs.readFileSync(under(root, "01"), "utf8"), "not a directory");
});

test("collectGarbage：删掉超过保留期的归档与残留的临时文件，其余不动", () => {
  const root = tmpDir();
  const now = Date.now();
  const put = (ref, text, ageMs) => {
    archiveText(root, ref, text);
    const t = new Date(now - ageMs);
    fs.utimesSync(under(root, ref.slice(0, 2), ref + ".txt"), t, t);
  };
  put("a000000000000001", "old", 40 * DAY);
  put("a000000000000002", "recent", 10 * DAY);
  put("a000000000000003", "edge", 2 * DAY);
  fs.mkdirSync(under(root, "be"));
  fs.writeFileSync(under(root, "be", "stale.tmp"), "half");
  const t = new Date(now - 2 * 60 * 60 * 1000);
  fs.utimesSync(under(root, "be", "stale.tmp"), t, t);
  fs.writeFileSync(under(root, "be", "fresh.tmp"), "half");
  fs.mkdirSync(under(root, "ff")); // 空分片目录
  // 保留 30 天
  assert.equal(collectGarbage(root, 30, now), 2);
  assert.deepEqual(fs.readdirSync(under(root, "a0")), ["a000000000000002.txt", "a000000000000003.txt"]);
  assert.deepEqual(fs.readdirSync(under(root, "be")), ["fresh.tmp"]);
  // 保留 3 天：只剩 2 天前的那一个
  assert.equal(collectGarbage(root, 3, now), 1);
  assert.deepEqual(fs.readdirSync(under(root, "a0")), ["a000000000000003.txt"]);
  // 根目录不存在：静默返回 0
  assert.equal(collectGarbage(under(root, "missing"), 30, now), 0);
});

test("maybeCollectGarbage：至多 6 小时一次；保留期为 0 表示永久保留", () => {
  const root = tmpDir();
  const t0 = 1_800_000_000_000;
  const put = (ref, ageMs) => {
    archiveText(root, ref, "x");
    const t = new Date(t0 - ageMs);
    fs.utimesSync(under(root, ref.slice(0, 2), ref + ".txt"), t, t);
  };
  put("b000000000000001", 40 * DAY);
  put("b000000000000002", 50 * DAY);
  // 保留期 0：这次什么都不删，但记下时间
  assert.equal(maybeCollectGarbage(root, 0, t0), 0);
  assert.equal(fs.readdirSync(under(root, "b0")).length, 2);
  // 6 小时内再调用：不扫描
  assert.equal(maybeCollectGarbage(root, 30, t0 + 60 * 60 * 1000), 0);
  assert.equal(fs.readdirSync(under(root, "b0")).length, 2);
  // 过了 6 小时：扫描并删除过期的两个
  assert.equal(maybeCollectGarbage(root, 30, t0 + 6 * 60 * 60 * 1000 + 1), 2);
  assert.deepEqual(fs.readdirSync(under(root, "b0")), []);
});

/** 造一个会产生折叠的请求 */
function foldable(protocol) {
  const script = [{ user: "s" }];
  for (let i = 0; i < 3; i++) script.push({ tool: "Bash", input: { command: "cat f" + i }, result: toolText(9000, "f" + i) });
  for (let i = 0; i < 30; i++) script.push({ tool: "Bash", input: { command: "x" }, result: toolText(300) });
  return render(script, protocol, { maxTokens: 4000 });
}

function hookCtx(options, protocol, agent) {
  const reports = [];
  return {
    ctx: { protocol, model: "test/model", stream: true, agent, options, state: {}, signal: undefined, report: (code, n) => reports.push([code, n]) },
    reports,
  };
}

test("钩子与中间件算出同一份计划：钩子归档的文件，正好是中间件写进桩里的路径", async () => {
  for (const protocol of PROTOCOLS) {
    const root = tmpDir();
    const options = { archiveDir: root, log: "never" };
    // 1) 钩子先跑（与 magpie 的顺序一致），不改请求体
    const forHook = foldable(protocol);
    const hookBefore = JSON.stringify(forHook);
    const { ctx, reports } = hookCtx(options, protocol, "zcode");
    assert.equal(await hook(forHook, ctx), undefined, protocol + "：钩子不改请求体");
    assert.equal(JSON.stringify(forHook), hookBefore, protocol + "：钩子不改请求体");
    const plan = planRequest(forHook, protocol, "test/model", resolveOptions(options));
    assert.ok(plan.applied.length > 0, protocol);
    assert.equal(reports.length, 1);
    assert.deepEqual(reports[0], ["ready", plan.applied.length]);
    // 2) 中间件后跑
    const forMw = foldable(protocol);
    assert.equal(middleware(forMw, { protocol, model: "test/model", agent: "zcode", options, state: {} }), forMw);
    // 3) 每个桩指向的文件都存在，且内容就是被替换掉的原文
    const flat = texts(forMw, protocol).filter((t) => typeof t === "string" && t.startsWith("[switchman folded"));
    assert.equal(flat.length, plan.applied.length, protocol);
    for (const it of plan.applied) {
      const expected = under(root, it.ref.slice(0, 2), it.ref + ".txt");
      assert.ok(it.stub.includes(root + "/" + it.ref.slice(0, 2) + "/" + it.ref + ".txt"), protocol + "：桩里应给出归档路径");
      assert.ok(fs.existsSync(expected), protocol + "：" + expected);
      assert.equal(fs.readFileSync(expected, "utf8"), it.unit.text, protocol + "：归档内容应与原文逐字节相同");
    }
    // 4) 钩子是幂等的：再来一遍不重写、报告 empty
    const second = hookCtx(options, protocol, "zcode");
    await hook(foldable(protocol), second.ctx);
    assert.deepEqual(second.reports, [["empty", 0]], protocol);
  }
});

test("钩子：没有折叠、mode=log、archive=false、agent 不在白名单时不归档", async () => {
  for (const options of [
    { archiveDir: tmpDir(), mode: "log" },
    { archiveDir: tmpDir(), archive: false },
    { archiveDir: tmpDir(), agents: "someone-else" },
    { archiveDir: tmpDir(), mode: "off" },
  ]) {
    const { ctx, reports } = hookCtx(options, "anthropic", "zcode");
    await hook(foldable("anthropic"), ctx);
    assert.equal(reports.length, 0, JSON.stringify(Object.keys(options)));
    assert.deepEqual(fs.readdirSync(under(options.archiveDir)), [], JSON.stringify(Object.keys(options)));
  }
  // 没有可折内容的请求
  const empty = tmpDir();
  const { ctx, reports } = hookCtx({ archiveDir: empty }, "anthropic", "zcode");
  await hook(render([{ user: "hi" }], "anthropic", {}), ctx);
  assert.equal(reports.length, 0);
  assert.deepEqual(fs.readdirSync(under(empty)), []);
});

test("钩子：任何异常都不抛到请求路径上", async () => {
  const { ctx } = hookCtx({ archiveDir: tmpDir() }, "anthropic", "zcode");
  for (const bad of [null, undefined, "x", {}, { messages: "nope" }]) {
    assert.equal(await hook(bad, ctx), undefined, String(bad));
  }
  assert.equal(await hook(foldable("anthropic"), null), undefined);
  assert.equal(await hook(foldable("anthropic"), undefined), undefined);
  // 已经取消的请求不归档
  const { ctx: cancelled, reports } = hookCtx({ archiveDir: tmpDir() }, "anthropic", "zcode");
  cancelled.signal = { aborted: true };
  await hook(foldable("anthropic"), cancelled);
  assert.equal(reports.length, 0);
  // 归档目录根本写不进去（那个位置被一个普通文件占着）：吞掉错误
  const holder = tmpDir();
  const blockedFile = under(holder, "blocked");
  fs.writeFileSync(blockedFile, "file where a directory should be");
  const { ctx: bad } = hookCtx({ archiveDir: blockedFile }, "anthropic", "zcode");
  await hook(foldable("anthropic"), bad);
});

test("archiveDir 支持 ~ 开头（在钩子里会被展开成绝对路径）", () => {
  const expanded = resolveArchiveDir("~/.config/magpie/switchman/archive");
  assert.ok(expanded.startsWith(os.homedir()));
  assert.ok(!expanded.startsWith("~"));
});
