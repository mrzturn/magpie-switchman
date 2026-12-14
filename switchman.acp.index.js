// 摘要内核的公开入口。网关钩子与 ZCode 插件的 MCP 服务都只从这里导入——
// 两边跑的是同一套纯函数，所以「钩子算出来的视图」和「工具执行时看到的会话」是同一个。

export { ACP_DEFAULTS, resolveAcpConfig, resolveGrowthTokens, resolveMinPressureBenefit } from "./switchman.acp.config.js";
export { initialAcpState, isAcpState, blockById, activeBlocks, coveredMessageIds, sessionKeyOf } from "./switchman.acp.state.js";
export { processTurn, collectContent, renderSummaryText, callKeyOfContent, droppedCompressTurns, SUMMARY_HEADER, DECOMPRESS_MAX_CHARS } from "./switchman.acp.view.js";
export { applyCompression, deactivateBlock } from "./switchman.acp.apply.js";
export { parseCompressArgs } from "./switchman.acp.parse.js";
export { renderNudgeText, countSummaryTokens } from "./switchman.acp.nudge.js";
export { computeFrontierRange, buildCompressibleRanges } from "./switchman.acp.recommend.js";
export { ACP_TOOLS, TOOL_NAMES, findAcpTools, baseToolName, hasSummaryTools, pickCompressToolFromMap, buildCompressSystemPrompt } from "./switchman.acp.tools.js";
export { statusText, searchContext, searchText } from "./switchman.acp.report.js";
export { anthropicToCore, applyView, findTool, usageOfResponse } from "./switchman.acp.anthropic.js";
export { computeAtomIds, atomBounds, snapToAtoms } from "./switchman.acp.atoms.js";
export { countMessageTokens } from "./switchman.acp.message.js";
export { refToIndex, indexToRef, blockRefToIndex } from "./switchman.acp.refs.js";
export { censusOf, CENSUS_CATEGORIES, stubInfoOf } from "./switchman.acp.census.js";

import { processTurn, collectContent, callKeyOfContent } from "./switchman.acp.view.js";
import { applyCompression, deactivateBlock } from "./switchman.acp.apply.js";
import { parseCompressArgs } from "./switchman.acp.parse.js";
import { statusText, searchContext, searchText } from "./switchman.acp.report.js";
import { initialAcpState } from "./switchman.acp.state.js";
import { contextWindowFor } from "./switchman.options.js";

/** 内核版本：状态文件与发布目录都带它，版本不符时拒绝带着旧状态跑 */
export const ACP_KERNEL_VERSION = 1;

/**
 * 工具执行前的准备：在状态副本上跑一遍 processTurn（不发 nudge），
 * 得到与网关上一请求一致的 refs、可压缩区间与决策。
 * state 为空时给一份新状态。返回 { state, messages, view, ranges, decision, limit, tokenCount, tokenCountSource }。
 */
export function openSession(opts) {
  const state = opts.state ? opts.state : initialAcpState();
  const messages = opts.messages || [];
  const limit = opts.limit > 0 ? opts.limit : contextWindowFor(opts.model || "", { contextWindow: 0, defaultContextWindow: 200000, modelWindows: {} });
  const usage = state.usage && typeof state.usage.input === "number" ? state.usage : null;
  const tokenCount = usage ? usage.input + usage.output : 0;
  // 先复制再处理：processTurn 会给新消息分配 ref、让戳记随水位下移，这些正是网关上一请求做过的，
  // 在副本上重做一遍得到与网关一致的状态，又不改动调用方传入的对象
  const draft = JSON.parse(JSON.stringify(state));
  const probe = processTurn({
    messages,
    state: draft,
    config: opts.config,
    limit,
    tokenCount,
    tokenCountSource: usage ? "usage" : "estimate",
    compressToolName: opts.compressToolName || null,
    injectNudge: false,
  });
  return {
    state: draft,
    messages,
    limit,
    ranges: probe.ranges,
    decision: probe.decision,
    tokenCount: probe.contextTokens,
    tokenCountSource: probe.tokenCountSource,
    viewTokens: probe.breakdown,
    // 视图本身也交给调用方：插件的面板按它画出「模型这一步实际看到了什么」（DNA 条带）
    view: probe.view,
  };
}

/**
 * 执行 compress。session 是 openSession 的返回值。
 * 返回 { ok, text, state }：ok 为 true 时 state 是可以落盘的新状态。
 */
export function runCompress(session, args, extra) {
  const parsed = parseCompressArgs(args);
  if (!parsed.ok) return { ok: false, text: "No blocks created.\nErrors:\n- " + parsed.error, state: session.state };
  const out = applyCompression({
    state: session.state,
    messages: session.messages,
    ranges: parsed.ranges,
    config: extra.config,
    metaToolNames: new Set(extra.compressToolName ? [extra.compressToolName] : []),
    callKey: callKeyOfContent(args),
    now: extra.now,
  });
  return { ok: out.blocksCreated > 0, text: out.result, state: out.state || session.state, outcome: out.outcome, blocks: out.blocks || [] };
}

/** 执行 decompress（只读取回，或 expand 展开一个块） */
export function runDecompress(session, args, extra) {
  const a = args && typeof args === "object" ? args : {};
  if (a.expand && a.blockId) {
    const b = deactivateBlock(session.state, String(a.blockId));
    if (!b) return { ok: false, text: "Unknown block " + a.blockId + ". Run acp_status to see the block ledger.", state: session.state };
    return { ok: true, text: `[Block ${b.blockId} expanded: its ${b.effectiveMessageIds.length} message(s) return to the conversation on the next request.]`, state: session.state };
  }
  const content = collectContent(session.messages, session.state, a);
  return { ok: content.ok, text: content.text, state: session.state };
}

/** 执行 search_context */
export function runSearch(session, args) {
  const a = args && typeof args === "object" ? args : {};
  if (typeof a.query !== "string" || a.query.trim() === "") return { ok: false, text: "search_context needs a non-empty `query`." };
  return { ok: true, text: searchText(searchContext(a.query, session.state, session.messages, a.limit)) };
}

/** 执行 acp_status */
export function runStatus(session, extra) {
  return { ok: true, text: statusText({ state: session.state, limit: session.limit, tokenCount: session.tokenCount, tokenCountSource: session.tokenCountSource, ranges: session.ranges, decision: session.decision, config: extra.config }) };
}
