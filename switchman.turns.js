// 每步明细：主线（非 sidecar）的每个请求在会话目录里追加一行 turns.jsonl，面板的时间线画的就是它。
//   请求处理完时追加（usage 为 null）→ 响应到了把这一行的 usage 就地补上；
//   旧会话没有这个文件时面板退回 usage.jsonl 的总量。
// 写入永远不参与请求决策：调用方包在 try/catch 里，写不进去也只是少一条记录。
import fs from "node:fs";
import path from "node:path";
import { activeBlocks } from "./switchman.acp.state.js";
import { CENSUS_CATEGORIES, censusOf } from "./switchman.acp.census.js";

export const TURNS_FILE = "turns.jsonl";
// v2：已完成的 compress 轮（思考 + 调用 + 结果）不再出现在视图里（见 switchman.acp.view.js 的 droppedCompressTurns）。
// 面板按每步的 v 决定重建这一步时用哪种视图规则，v1 的历史步仍按旧规则（旧调用换成短指针）还原
export const TURNS_VERSION = 2;

/**
 * 请求自带的系统提示文本。四种协议放的位置不同：anthropic 在 body.system（字符串或文本块数组），
 * responses 在 instructions， gemini 在 systemInstruction；chat 的在消息里，由普查按 system 角色计入，这里给空串。
 */
export function systemTextOf(protocol, body) {
  if (!body || typeof body !== "object") return "";
  if (protocol === "responses") return typeof body.instructions === "string" ? body.instructions : "";
  if (protocol === "gemini") {
    const si = body.systemInstruction || body.system_instruction;
    if (!si || !Array.isArray(si.parts)) return "";
    const out = [];
    for (const p of si.parts) if (p && typeof p.text === "string") out.push(p.text);
    return out.join("\n\n");
  }
  if (protocol !== "anthropic") return "";
  const s = body.system;
  if (typeof s === "string") return s;
  if (!Array.isArray(s)) return "";
  const out = [];
  for (const b of s) if (b && typeof b.text === "string") out.push(b.text);
  return out.join("\n\n");
}

/**
 * 网关接线点：一步处理完、会话落盘之后调用。自己做普查、组记录、追加。
 * 明细只是旁路日志，不能影响请求：任何失败都吞掉，有 onError 就告诉它一声。返回写下去的记录或 null。
 * input: { dir, fresh, at, ms, generation, model, protocol, limit, view, state, systemText, tools, nudgeText,
 *          contextTokens, tokenCountSource, messages, before, ccr, nudge（视图里的 nudge 单元或 null）, decision, onError }
 */
export function journalTurn(input) {
  try {
    const census = censusOf({
      view: input.view,
      state: input.state,
      systemText: input.systemText,
      tools: input.tools,
      nudgeText: input.nudgeText,
    });
    const d = input.nudge && input.nudge.decision ? input.nudge.decision : null;
    // 「这一步新折的」= 这次生效的折叠里，上一步视图还没有的那些（CCR 每个请求都会把旧桩重新套上）。
    // 只认视图里看得见的桩：被摘要块盖住的消息也都在 plan.applied 里，但它们不在模型的上下文中，不算事件。
    const seen = prevFoldRefs(input.dir);
    const visible = new Set();
    for (const it of census.items) if (it.cat === "folded" && it.arc) visible.add(it.arc);
    const ccr = [];
    for (const f of Array.isArray(input.ccr) ? input.ccr : []) if (f && f.ref && visible.has(f.ref) && !seen.has(f.ref)) ccr.push(f);
    // 块的增减发生在两次请求之间（模型调用 compress / decompress 时是插件进程在改状态），
    // 所以「上一步的块清单」以明细文件最后一条记录为准；请求开始时读到的状态里新块已经在了
    const prev = input.fresh === true ? null : lastRecordOf(input.dir);
    const before = prev && Array.isArray(prev.blocks) ? prev.blocks : input.before;
    const record = turnRecordOf({
      seq: nextTurnSeq(input.dir, input.fresh === true),
      at: input.at,
      ms: Math.max(0, Math.min(600000, input.ms || 0)),
      generation: input.generation,
      model: input.model,
      protocol: input.protocol,
      limit: input.limit,
      census,
      contextTokens: input.contextTokens,
      tokenCountSource: input.tokenCountSource,
      messages: input.messages,
      viewMessages: input.view ? input.view.length : 0,
      ledger: ledgerOf(input.state),
      before,
      ccr,
      nudge: d ? { tier: d.tier, reason: d.reason } : null,
      decision: input.decision,
    });
    appendTurn(input.dir, record);
    return record;
  } catch (e) {
    if (typeof input.onError === "function") input.onError(e);
    return null;
  }
}

/** 活动块的简报：面板的折叠块列表与时间线旗标都用它 */
export function ledgerOf(state) {
  const out = [];
  if (!state || !Array.isArray(state.blocks)) return out;
  for (const b of activeBlocks(state)) {
    out.push({
      id: b.blockId,
      tier: b.tier,
      from: b.startRef,
      to: b.endRef,
      n: Array.isArray(b.effectiveMessageIds) ? b.effectiveMessageIds.length : 0,
      was: b.compressedTokens,
      tok: b.summaryTokens,
      kids: Array.isArray(b.directBlockIds) ? b.directBlockIds.slice() : [],
    });
  }
  return out;
}

/**
 * 一步里发生的事：由处理前后的活动块与这一步的决策差分出来。
 *   start / reset  会话首次出现 / 宿主历史被重置
 *   block          新块（层、覆盖范围、压掉了多少）
 *   distill        新的高层块吃掉了哪些低层块
 *   expand         块被停用（decompress expand）
 *   nudge          这一步注入了提示
 */
export function eventsOf(input) {
  const before = Array.isArray(input.before) ? input.before : [];
  const after = Array.isArray(input.after) ? input.after : [];
  const events = [];
  if (input.generation === "new") events.push({ t: "start" });
  if (input.generation === "reset") events.push({ t: "reset" });
  const beforeIds = new Set(before.map((b) => b.id));
  const afterIds = new Set(after.map((b) => b.id));
  const consumed = new Set();
  for (const b of after) {
    if (beforeIds.has(b.id)) continue;
    for (const k of b.kids) consumed.add(k);
    if (b.kids.length > 0) events.push({ t: "distill", id: b.id, tier: b.tier, kids: b.kids.slice(), tok: b.tok });
    else events.push({ t: "block", id: b.id, tier: b.tier, from: b.from, to: b.to, n: b.n, was: b.was, tok: b.tok });
  }
  for (const b of before) if (!afterIds.has(b.id) && !consumed.has(b.id)) events.push({ t: "expand", id: b.id });
  if (input.nudge) events.push({ t: "nudge", tier: input.nudge.tier, reason: input.nudge.reason });
  return events;
}

/**
 * 一步的明细记录。input:
 *   seq, at, ms, generation, model, protocol, limit
 *   census                              censusOf 的结果（这一步的视图普查）
 *   contextTokens, tokenCountSource     决策用的上下文水位（上一次实报的 input+output）及其来源
 *   messages, viewMessages              请求里的消息数 / 视图里的条数
 *   ledger, before                      处理后 / 处理前的活动块简报（ledgerOf）
 *   ccr                                 这一步 CCR 新折叠的工具结果 [{ ref, orig, what }]（归档 ref）
 *   nudge                               { tier, reason } 或 null
 *   decision                            processTurn 的 decision
 */
export function turnRecordOf(input) {
  const census = input.census;
  const est = {};
  for (let i = 0; i < CENSUS_CATEGORIES.length; i++) est[CENSUS_CATEGORIES[i]] = census.totals[CENSUS_CATEGORIES[i]];
  const folds = [];
  // 视图里全部的桩（含之前各步留下的）：ref 是原文归档的哈希，m 是这条消息的 ACP ref
  for (const it of census.items) if (it.cat === "folded") folds.push({ ref: it.arc || null, m: it.ref || null, orig: it.orig, what: it.what });
  // 这一步 CCR 新折叠的工具结果（归档 ref）；folds 是视图里全部的桩，含之前各步留下的
  const ccr = [];
  for (const f of Array.isArray(input.ccr) ? input.ccr : []) ccr.push({ ref: f.ref, orig: f.orig, what: f.what });
  const d = input.decision || {};
  const b = d.breakdown || {};
  return {
    v: TURNS_VERSION,
    seq: input.seq,
    at: input.at,
    ms: input.ms,
    gen: input.generation,
    model: input.model,
    protocol: input.protocol,
    limit: input.limit,
    src: input.tokenCountSource,
    ctx: input.contextTokens,
    est,
    n: census.counts,
    inj: census.overlays.injected,
    metaTools: census.overlays.metaTools,
    estTotal: census.total,
    msgs: input.messages,
    view: input.viewMessages,
    blocks: input.ledger,
    folds,
    ccr,
    events: eventsOf({ generation: input.generation, before: input.before, after: input.ledger, nudge: input.nudge }),
    ops: { t1: b.t1Eff, t2: b.t2Pen, t3: b.t3Pen },
    growth: d.growthSinceReference,
    floor: d.growthFloor,
    thr: d.tierThresholds,
    usage: null,
  };
}

/** 解析 turns.jsonl 的文本：坏行跳过；末尾写了一半的行（读到时网关正在追加）算 partial */
export function parseTurns(text) {
  const turns = [];
  let partial = false;
  if (typeof text !== "string" || text === "") return { turns, partial };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    let rec = null;
    try {
      rec = JSON.parse(line);
    } catch (e) {
      rec = null;
    }
    if (!rec || typeof rec !== "object" || typeof rec.seq !== "number") {
      if (i === lines.length - 1) partial = true;
      continue;
    }
    turns.push(rec);
  }
  return { turns, partial };
}

const nextSeq = new Map(); // dir → 下一个 seq
const pendingSeq = new Map(); // dir → 等 usage 的那一步
const foldRefs = new Map(); // dir → 上一步视图里已有的桩（归档 ref）：CCR 每个请求都会把旧桩重新套上，靠它分辨「这一步新折的」

export function resetTurnCaches() {
  nextSeq.clear();
  pendingSeq.clear();
  foldRefs.clear();
}

function turnsPath(dir) {
  if (typeof dir !== "string" || dir === "") throw new Error("turns: session dir required");
  return path.join(dir, TURNS_FILE);
}

/** 下一步的编号：接着文件里已有的行数往下编；目录刚清过（新会话或重置）从 1 起 */
export function nextTurnSeq(dir, fresh) {
  if (fresh) {
    nextSeq.delete(dir);
    pendingSeq.delete(dir);
    foldRefs.delete(dir);
    return 1;
  }
  const cached = nextSeq.get(dir);
  if (cached !== undefined) return cached;
  let n = 0;
  try {
    n = parseTurns(fs.readFileSync(turnsPath(dir), "utf8")).turns.length;
  } catch (e) {
    n = 0;
  }
  return n + 1;
}

/** 追加一步（请求处理完、会话落盘之后调用）。
 *  上一步的响应没等到就来了新的一步（中断 / 出错）：上一步不会再有 usage，标成 abandoned，
 *  免得进程重启后的回填把它错当成「等 usage 的那一步」。 */
export function appendTurn(dir, record) {
  const file = turnsPath(dir);
  const pending = pendingSeq.get(dir);
  if (pending !== undefined) {
    const lines = readLines(file);
    if (lines) {
      for (let i = 0; i < lines.length; i++) {
        const prev = parseLine(lines[i]);
        if (!prev || prev.seq !== pending) continue;
        if (prev.usage == null) {
          prev.abandoned = true;
          rewriteLine(file, lines, i, prev);
        }
        break;
      }
    }
  }
  fs.appendFileSync(file, JSON.stringify(record) + "\n");
  nextSeq.set(dir, record.seq + 1);
  pendingSeq.set(dir, record.seq);
  foldRefs.set(dir, foldRefSetOf(record));
}

/** 一条记录里的桩（归档 ref）集合 */
function foldRefSetOf(record) {
  const s = new Set();
  const folds = record && Array.isArray(record.folds) ? record.folds : [];
  for (let i = 0; i < folds.length; i++) if (folds[i] && folds[i].ref) s.add(folds[i].ref);
  return s;
}

/** 明细文件最后一条有效记录；没有文件或一行都解析不出来时返回 null */
function lastRecordOf(dir) {
  const lines = readLines(turnsPath(dir));
  if (!lines) return null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const rec = parseLine(lines[i]);
    if (rec && typeof rec.seq === "number") return rec;
  }
  return null;
}

/** 上一步视图里已有的桩：进程重启过（缓存没有）就从文件里最后一条记录恢复 */
function prevFoldRefs(dir) {
  const cached = foldRefs.get(dir);
  if (cached) return cached;
  const s = new Set();
  const rec = lastRecordOf(dir);
  if (rec) for (const f of rec.folds || []) if (f && f.ref) s.add(f.ref);
  foldRefs.set(dir, s);
  return s;
}

/** 读出 turns.jsonl 的各行；读不到返回 null */
function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n");
  } catch (e) {
    return null;
  }
}

/** 一行还原成记录；空行 / 坏行返回 null */
function parseLine(line) {
  if (line.trim() === "") return null;
  try {
    const rec = JSON.parse(line);
    return rec && typeof rec === "object" ? rec : null;
  } catch (e) {
    return null;
  }
}

/** 把第 target 行换成 rec（整文件原子改写）；返回是否写成功 */
function rewriteLine(file, lines, target, rec) {
  lines[target] = JSON.stringify(rec);
  const tmp = file + ".tmp";
  try {
    fs.writeFileSync(tmp, lines.join("\n"));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try {
      fs.writeFileSync(file, lines.join("\n"));
      return true;
    } catch (e2) {
      return false;
    }
  }
}

/**
 * 响应到了：把这一步的 usage 就地补上（整文件原子改写），返回是否改到了。
 * 改进程里记着的那一步；进程重启过（没记）就只认文件里的最后一条——它就是等 usage 的那一步。
 */
export function completeTurn(dir, usage) {
  if (!usage || typeof usage.input !== "number") return false;
  const file = turnsPath(dir);
  const lines = readLines(file);
  if (!lines) return false;
  const want = pendingSeq.get(dir);
  let target = -1;
  for (let i = 0; i < lines.length; i++) {
    const rec = parseLine(lines[i]);
    if (!rec) continue;
    if (want !== undefined) {
      if (rec.seq === want) target = i;
    } else {
      target = i; // 内存里没记：取最后一条
    }
  }
  if (target < 0) return false;
  const rec = parseLine(lines[target]);
  if (!rec || rec.usage != null) return false;
  rec.usage = { input: usage.input, output: usage.output };
  if (!rewriteLine(file, lines, target, rec)) return false;
  pendingSeq.delete(dir);
  return true;
}
