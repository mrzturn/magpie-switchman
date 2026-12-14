// 每步明细的单元测试：块简报、事件差分、记录组装、容错解析、落盘与 usage 回填。
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  TURNS_FILE,
  TURNS_VERSION,
  ledgerOf,
  eventsOf,
  turnRecordOf,
  parseTurns,
  resetTurnCaches,
  nextTurnSeq,
  appendTurn,
  completeTurn,
} from "../switchman.turns.js";
import { censusOf } from "../switchman.acp.census.js";

/** 只接受落在 root 之内的路径：动态片段拼接后校验边界 */
function fileIn(root, ...parts) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error("path escapes root: " + target);
  return target;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "switchman-turns-"));
after(() => {
  resetTurnCaches();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const block = (over) =>
  Object.assign(
    { blockId: "b1", startRef: "m00002", endRef: "m00005", summary: "s", topic: "t", tier: 1, directMessageIds: [], directBlockIds: [], effectiveMessageIds: ["a", "b", "c", "d"], compressedTokens: 1200, summaryTokens: 40, active: true, callKey: null, createdAt: 1 },
    over
  );

const rec = (seq, generation) => turnRecordOf({ seq, at: seq, ms: 1, generation, census: censusOf({}) });

test("ledgerOf：只列活动块，字段是面板要的简报", () => {
  const state = {
    blocks: [
      block({ blockId: "b1" }),
      block({ blockId: "b2", startRef: "m00006", endRef: "m00009", effectiveMessageIds: ["e", "f"], compressedTokens: 800 }),
      block({ blockId: "b3", tier: 2, startRef: "m00002", endRef: "m00012", directBlockIds: ["b1", "b2"], effectiveMessageIds: ["a", "b", "c", "d", "e", "f"], compressedTokens: 2000, summaryTokens: 60 }),
      block({ blockId: "b0", active: false }),
    ],
  };
  assert.deepEqual(ledgerOf(state), [
    { id: "b1", tier: 1, from: "m00002", to: "m00005", n: 4, was: 1200, tok: 40, kids: [] },
    { id: "b2", tier: 1, from: "m00006", to: "m00009", n: 2, was: 800, tok: 40, kids: [] },
    { id: "b3", tier: 2, from: "m00002", to: "m00012", n: 6, was: 2000, tok: 60, kids: ["b1", "b2"] },
  ]);
  assert.deepEqual(ledgerOf(null), []);
  assert.deepEqual(ledgerOf({}), []);
  // kids 是副本：改简报不影响状态
  const copy = ledgerOf(state);
  copy[2].kids.push("b9");
  assert.deepEqual(state.blocks[2].directBlockIds, ["b1", "b2"]);
});

const t1 = { id: "b1", tier: 1, from: "m00002", to: "m00005", n: 4, was: 1200, tok: 40, kids: [] };
const t1b = { id: "b2", tier: 1, from: "m00006", to: "m00009", n: 4, was: 900, tok: 35, kids: [] };
const t2 = { id: "b3", tier: 2, from: "m00002", to: "m00012", n: 10, was: 2100, tok: 60, kids: ["b1", "b2"] };

test("eventsOf：新会话 / 重置 / 新块 / 蒸馏 / 展开 / 提示", () => {
  assert.deepEqual(eventsOf({ generation: "new", before: [], after: [t1], nudge: null }), [{ t: "start" }, { t: "block", id: "b1", tier: 1, from: "m00002", to: "m00005", n: 4, was: 1200, tok: 40 }]);
  assert.deepEqual(eventsOf({ generation: "continue", before: [t1], after: [t1], nudge: null }), []);
  assert.deepEqual(eventsOf({ generation: "reset", before: [t1], after: [t1], nudge: { tier: 1, reason: "T1 effective 60000 >= 50000, growth 6000" } }), [
    { t: "reset" },
    { t: "nudge", tier: 1, reason: "T1 effective 60000 >= 50000, growth 6000" },
  ]);
  // 蒸馏：新高层块吃掉的低层块不算展开
  assert.deepEqual(eventsOf({ generation: "continue", before: [t1, t1b], after: [t2], nudge: null }), [{ t: "distill", id: "b3", tier: 2, kids: ["b1", "b2"], tok: 60 }]);
  // expand：块消失且没被任何新块吃掉
  assert.deepEqual(eventsOf({ generation: "continue", before: [t1], after: [], nudge: null }), [{ t: "expand", id: "b1" }]);
  // 同一步既有新块又有提示
  const both = eventsOf({ generation: "continue", before: [], after: [t1], nudge: { tier: 1, reason: "r" } });
  assert.deepEqual(both.map((e) => e.t), ["block", "nudge"]);
  // 入参缺失不抛错
  assert.deepEqual(eventsOf({}), []);
});

test("turnRecordOf：记录带全部类别、折叠明细、事件与决策水位，usage 先为 null", () => {
  const view = [
    { id: "u", role: "user", contentType: "text", text: "hello there" },
    { id: "r", role: "user", contentType: "tool-result", toolCallId: "c", toolName: "Bash", text: "[switchman folded · tool result Bash · ~6,438 tok · 156 lines · ref ab12cd34]\nbody" },
  ];
  const census = censusOf({ view, systemText: "sys", tools: [] });
  const record = turnRecordOf({
    seq: 7,
    at: 1700000000000,
    ms: 42,
    generation: "continue",
    model: "zhipu/glm-5.4",
    protocol: "anthropic",
    limit: 500000,
    census,
    contextTokens: 123456,
    tokenCountSource: "usage",
    messages: 40,
    viewMessages: view.length,
    ledger: [t1],
    before: [],
    ccr: [{ ref: "ab12cd34", orig: 6438, what: "tool result Bash" }],
    nudge: { tier: 1, reason: "T1 effective 60000 >= 50000, growth 6000" },
    decision: { breakdown: { t1Eff: 60000, t2Pen: 0, t3Pen: 0 }, growthSinceReference: 6000, growthFloor: 22500, tierThresholds: { 1: 50000, 2: 75000, 3: 75000 } },
  });
  assert.equal(record.v, TURNS_VERSION);
  assert.equal(record.seq, 7);
  assert.equal(record.at, 1700000000000);
  assert.equal(record.gen, "continue");
  assert.equal(record.src, "usage");
  assert.equal(record.ctx, 123456);
  assert.equal(record.msgs, 40);
  assert.equal(record.view, 2);
  assert.equal(record.est.user, census.totals.user);
  assert.equal(record.est.folded, census.totals.folded);
  assert.equal(record.estTotal, census.total);
  assert.deepEqual(record.folds, [{ ref: "ab12cd34", m: null, orig: 6438, what: "tool result Bash" }]);
  assert.deepEqual(record.ccr, [{ ref: "ab12cd34", orig: 6438, what: "tool result Bash" }]);
  assert.deepEqual(record.blocks, [t1]);
  assert.deepEqual(record.events, [{ t: "block", id: "b1", tier: 1, from: "m00002", to: "m00005", n: 4, was: 1200, tok: 40 }, { t: "nudge", tier: 1, reason: "T1 effective 60000 >= 50000, growth 6000" }]);
  assert.deepEqual(record.ops, { t1: 60000, t2: 0, t3: 0 });
  assert.equal(record.growth, 6000);
  assert.equal(record.floor, 22500);
  assert.deepEqual(record.thr, { 1: 50000, 2: 75000, 3: 75000 });
  assert.equal(record.usage, null);
  // 决策缺失时不抛错
  const bare = turnRecordOf({ seq: 1, at: 1, ms: 1, generation: "new", census });
  assert.deepEqual(bare.events, [{ t: "start" }]);
  assert.deepEqual(bare.ops, { t1: undefined, t2: undefined, t3: undefined });
  assert.deepEqual(bare.ccr, []);
});

test("parseTurns：坏行跳过，末尾写了一半的行算 partial", () => {
  const good = JSON.stringify({ v: 1, seq: 1, usage: null }) + "\n" + JSON.stringify({ v: 1, seq: 2, usage: { input: 10, output: 2 } }) + "\n";
  const parsed = parseTurns(good);
  assert.deepEqual(parsed.turns.map((t) => t.seq), [1, 2]);
  assert.equal(parsed.partial, false);
  // 中间有坏行：跳过，不算 partial
  const mid = parseTurns(good + "not json\n" + JSON.stringify({ seq: 3 }) + "\n");
  assert.deepEqual(mid.turns.map((t) => t.seq), [1, 2, 3]);
  assert.equal(mid.partial, false);
  // 末尾截断
  const tail = parseTurns(good + '{"v":1,"seq":3,"est":{');
  assert.deepEqual(tail.turns.map((t) => t.seq), [1, 2]);
  assert.equal(tail.partial, true);
  // 没有 seq 的行一律不算
  assert.deepEqual(parseTurns('{"a":1}\n'), { turns: [], partial: false });
  assert.deepEqual(parseTurns(""), { turns: [], partial: false });
  assert.deepEqual(parseTurns(undefined), { turns: [], partial: false });
});

test("turns 文件：追加 → 回填 usage → 重启后按文件续编", () => {
  const dir = fileIn(tmp, "s1");
  fs.mkdirSync(dir);
  const file = fileIn(dir, TURNS_FILE);

  assert.equal(nextTurnSeq(dir, true), 1, "新会话从 1 起");
  appendTurn(dir, rec(1, "new"));
  assert.equal(nextTurnSeq(dir, false), 2, "进程内接着编");
  assert.deepEqual(parseTurns(fs.readFileSync(file, "utf8")).turns.map((t) => t.seq), [1]);

  // 响应到了：把 seq 1 的 usage 补上
  assert.equal(completeTurn(dir, { input: 100, output: 20 }), true);
  const [first] = parseTurns(fs.readFileSync(file, "utf8")).turns;
  assert.deepEqual(first.usage, { input: 100, output: 20 });
  assert.equal(completeTurn(dir, { input: 101, output: 0 }), false, "没有待回填的记录了");
  assert.equal(completeTurn(dir, { output: 3 }), false, "没有 input 的 usage 不写");

  // 第二步的响应没等到就来了第三步：第二步标成 abandoned，不会被之后的回填错认
  appendTurn(dir, rec(2, "continue"));
  appendTurn(dir, rec(3, "continue"));
  let turns = parseTurns(fs.readFileSync(file, "utf8")).turns;
  assert.deepEqual(turns.map((t) => t.usage), [{ input: 100, output: 20 }, null, null]);
  assert.equal(turns[1].abandoned, true);
  assert.equal(turns[2].abandoned, undefined);
  // 进程「重启」：编号按文件续，回填只认最后一条（就是等 usage 的那一步）
  resetTurnCaches();
  assert.equal(nextTurnSeq(dir, false), 4, "重启后按文件里已有的行数续编");
  assert.equal(completeTurn(dir, { input: 200, output: 5 }), true);
  turns = parseTurns(fs.readFileSync(file, "utf8")).turns;
  assert.deepEqual(turns.map((t) => t.usage), [{ input: 100, output: 20 }, null, { input: 200, output: 5 }]);

  // 重置（目录被清）后重新从 1 起，不会去补一条已不存在的记录
  fs.rmSync(file);
  assert.equal(completeTurn(dir, { input: 300, output: 1 }), false);
  assert.equal(nextTurnSeq(dir, true), 1);
  assert.equal(nextTurnSeq(fileIn(tmp, "nope"), false), 1, "没有文件的目录从 1 起");
});

test("turns 文件：回填是原子改写，临时文件不残留", () => {
  const dir = fileIn(tmp, "s2");
  fs.mkdirSync(dir);
  appendTurn(dir, rec(1, "new"));
  assert.equal(completeTurn(dir, { input: 9, output: 1 }), true);
  assert.deepEqual(fs.readdirSync(dir), [TURNS_FILE]);
});
