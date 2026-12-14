// acp_status 与 search_context 的输出（对应 bili 的 report.ts / search，取其主干并简化）。

import { activeBlocks } from "./switchman.acp.state.js";
import { refToIndex } from "./switchman.acp.refs.js";
import { countMessageTokens, numericRefOf, isSynthetic } from "./switchman.acp.message.js";
import { countSummaryTokens } from "./switchman.acp.nudge.js";

function formatK(n) {
  return n >= 100000 ? Math.round(n / 1000) + "K" : n >= 10000 ? (n / 1000).toFixed(1) + "K" : String(Math.round(n));
}

function clip(s, n) {
  const t = (s || "").replace(/\s+/g, " ").trim();
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
}

function rangeLine(r) {
  const kinds = [];
  if (r.toolMsgs) kinds.push(r.toolMsgs + " tool");
  if (r.userMsgs) kinds.push(r.userMsgs + " user");
  return `• ${r.startRef}–${r.endRef}  ${r.count} msgs  ${formatK(r.tokens)} tok${kinds.length ? "  (" + kinds.join(", ") + ")" : ""}`;
}

/**
 * 状态总览。input: { state, limit, tokenCount, tokenCountSource, ranges, decision }
 * ranges / decision 由 processTurn（injectNudge=false）给出。
 */
export function statusText(input) {
  const { state, ranges, decision } = input;
  const limit = input.limit || 0;
  const usage = limit > 0 ? Math.round((input.tokenCount / limit) * 100) : 0;
  const live = activeBlocks(state);
  const byTier = { 1: [], 2: [], 3: [] };
  let compressedTok = 0;
  let summaryTok = 0;
  for (const b of live) {
    byTier[b.tier].push(b);
    compressedTok += b.compressedTokens;
    summaryTok += countSummaryTokens(b.summary);
  }
  const lines = [];
  lines.push(`ACP Status: ${formatK(input.tokenCount)}/${formatK(limit)} tok (${usage}%, source: ${input.tokenCountSource})`);
  lines.push(`Compressible now (T1): ${formatK(ranges.effectiveTokens)} tok in ${ranges.effective.length} range(s)`);
  lines.push(`Summaries: ${formatK(compressedTok)} tok → ${formatK(summaryTok)} tok in ${live.length} block(s)` + (byTier[2].length || byTier[3].length ? ` (T2: ${byTier[2].length}, T3: ${byTier[3].length})` : ""));
  lines.push(`Compression ops: ${state.stats.compressionCount}  ·  nudges shown: ${state.nudge.compressionNudges || 0}`);
  if (decision) {
    const d = decision;
    const statusLabel = d.overdue
      ? `MANDATORY OVERDUE (T${d.tier}, attempt #${d.attempts})`
      : d.shouldInject
        ? `MANDATORY DUE NOW (T${d.tier})`
        : state.nudge && state.nudge.pendingTier
          ? `MANDATORY PENDING (T${state.nudge.pendingTier}, attempt #${state.nudge.pendingAttempts || 1})`
          : "not due";
    lines.push(
      `Nudge: ${statusLabel} — growth since last anchor ${formatK(Math.max(0, d.growthSinceReference))} / ${formatK(d.growthFloor)} tok` +
        ` · T1 pending ${formatK(d.breakdown.t1Eff)} / ${formatK(d.tierThresholds[1])}`,
    );
  }
  const notes = [];
  if (ranges.frontier && (!input.config || input.config.appendOnly !== false)) {
    const f = ranges.frontier;
    const small = f.chars < (input.config ? input.config.minCompressRange : 5000) ? "  [too small alone]" : "";
    notes.push("FRONTIER (append-only mandatory range — must fold entire span):");
    notes.push(rangeLine(f) + small);
  } else if (ranges.compressible.length > 0) {
    notes.push("COMPRESSIBLE RANGES (oldest first):");
    for (const r of ranges.compressible.slice(0, 12)) notes.push(r.chars < (input.config ? input.config.minCompressRange : 5000) ? rangeLine(r) + "  [too small alone]" : rangeLine(r));
    if (ranges.compressible.length > 12) notes.push(`… ${ranges.compressible.length - 12} more`);
  } else notes.push("COMPRESSIBLE RANGES: none");
  if (decision && decision.protectedRanges && decision.protectedRanges.length > 0) {
    notes.push("PROTECTED (not compressible):");
    for (const r of decision.protectedRanges.slice(0, 8)) notes.push(`• ${r.startRef}–${r.endRef}  ${r.count} msgs  ${formatK(r.tokens)} tok`);
  }
  if (live.length > 0) {
    notes.push("BLOCKS (tier, range, savings, topic):");
    for (const b of live) {
      notes.push(`${"T" + b.tier}: ${b.blockId}  ${b.startRef}–${b.endRef}  ${b.effectiveMessageIds.length} msgs  ${formatK(b.compressedTokens)}→${formatK(countSummaryTokens(b.summary))} tok${b.topic ? "  " + clip(b.topic, 60) : ""}`);
    }
  }
  return lines.join("\n") + "\n" + notes.join("\n");
}

/** 查询词：小写、去停用词与单字符 */
function termsOf(query) {
  const stop = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "was", "were", "的", "了", "和", "与", "在"]);
  return String(query || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_#.-]+/u)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !stop.has(t))
    .slice(0, 12);
}

/**
 * 在压缩块的摘要与被折原文里按关键词检索。
 * 返回 [{ block, score, snippet }]，按得分降序，最多 limit 条。
 */
export function searchContext(query, state, messages, limit) {
  const terms = termsOf(query);
  if (terms.length === 0) return { terms, hits: [] };
  const max = Math.max(1, Math.min(50, typeof limit === "number" ? limit : 5));
  const byId = new Map();
  for (const m of messages) byId.set(m.id, m);
  const hits = [];
  for (const b of activeBlocks(state)) {
    const topic = (b.topic || "").toLowerCase();
    const summary = (b.summary || "").toLowerCase();
    let score = 0;
    let firstAt = -1;
    for (const t of terms) {
      if (topic.includes(t)) score += 3;
      let at = summary.indexOf(t);
      let n = 0;
      while (at >= 0 && n < 5) {
        if (firstAt < 0) firstAt = at;
        score += 2;
        n++;
        at = summary.indexOf(t, at + t.length);
      }
    }
    // 被折原文：一条命中记 1 分（原文往往很长，只作为「这个块里提到过」的信号）
    let rawHit = 0;
    for (const id of b.effectiveMessageIds) {
      const m = byId.get(id);
      if (!m || !m.text) continue;
      const text = m.text.length > 60000 ? m.text.slice(0, 60000).toLowerCase() : m.text.toLowerCase();
      if (terms.some((t) => text.includes(t))) rawHit++;
    }
    score += Math.min(rawHit, 20);
    if (score > 0) {
      const from = firstAt >= 0 ? Math.max(0, firstAt - 60) : 0;
      hits.push({ block: b, score, rawHits: rawHit, snippet: clip(b.summary.slice(from), 200) });
    }
  }
  hits.sort((x, y) => y.score - x.score);
  return { terms, hits: hits.slice(0, max), total: hits.length };
}

/** search_context 的结果文本 */
export function searchText(result) {
  if (result.hits.length === 0) return `No compressed block matches "${result.terms.join(" ")}".`;
  const lines = [`Top ${result.hits.length} block(s) for "${result.terms.join(" ")}":`];
  for (const h of result.hits) {
    const b = h.block;
    lines.push(`- ${b.blockId} (T${b.tier})  ${b.startRef}–${b.endRef}  ${formatK(b.compressedTokens)} tok${b.topic ? "  " + clip(b.topic, 50) : ""}${h.rawHits ? `  [${h.rawHits} original message(s) mention it]` : ""}`);
    if (h.snippet) lines.push(`  ${h.snippet}`);
  }
  lines.push("Call decompress with the block id to read the original content.");
  return lines.join("\n");
}

/** 当前视图里各部分的 token（状态与日志用） */
export function breakdownOf(messages, state) {
  const out = { text: 0, tool: 0, reasoning: 0 };
  for (const m of messages) {
    if (!m || isSynthetic(m)) continue;
    if (!numericRefOf(state, m)) continue;
    const t = countMessageTokens(m);
    if (m.contentType === "tool-result") out.tool += t;
    else if (m.contentType === "reasoning") out.reasoning += t;
    else out.text += t;
  }
  return out;
}

/** ref 按序号排序的比较函数 */
export function byRef(a, b) {
  return (refToIndex(a) || 0) - (refToIndex(b) || 0);
}
