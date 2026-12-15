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
import { findTextToolCalls, parseTextToolCall } from "./switchman.acp.textcall.js";
import { statusText, searchContext, searchText } from "./switchman.acp.report.js";
import { initialAcpState } from "./switchman.acp.state.js";
import { contextWindowFor } from "./switchman.options.js";

export { parseTextToolCall, findTextToolCalls, isTextToolCall } from "./switchman.acp.textcall.js";

/** 内核版本：状态文件与发布目录都带它，版本不符时拒绝带着旧状态跑 */
export const ACP_KERNEL_VERSION = 1;

/** 正文形式调用的备忘录上限（key → 结果），超出后丢最旧的 */
const TEXT_CALL_MEMO = 50;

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

/**
 * 补执行正文形式的 compress 调用（见 switchman.acp.textcall.js）。
 * 必须在 processTurn 之后调用：范围校验要用 state.messageRefs，新消息得先有 ref。
 * 每个调用（按参数内容的 key）只处理一次，结果记在 state.meta.textCalls（key → applied | refused | invalid），
 * 之后同一份正文再出现在请求里也不重复试。
 * 多坨并存时从最新的一坨试起：每次重试时 nudge 给的前沿都比上一次长，最新那份摘要覆盖的范围最宽。
 * 返回 { state, handled, applied }：
 *   state   可以落盘的状态（不改入参；有调用被处理过时带备忘录，建块成功时就是新状态）
 *   handled 本次新处理的调用 [{ key, status, at }]（不含备忘录里已有的，最新在前）
 *   applied 本次建块成功的个数；> 0 时调用方应在新状态上重跑 processTurn 再算视图与 nudge
 */
export function recoverTextToolCalls(opts) {
  const state = opts.state;
  const toolName = opts.compressToolName;
  const found = toolName ? findTextToolCalls(opts.messages, [toolName]) : [];
  let next = state;
  const memo = {};
  const handled = [];
  let applied = 0;
  const done = (state.meta && state.meta.textCalls) || {};
  for (const key of Object.keys(done)) memo[key] = done[key];
  const metaToolNames = new Set([toolName]);
  for (let k = found.length - 1; k >= 0; k--) {
    const f = found[k];
    const key = callKeyOfContent(f.args);
    if (memo[key]) continue;
    const parsed = parseCompressArgs(f.args);
    let status;
    if (!parsed.ok) {
      status = "invalid";
    } else {
      // 与真实调用同一条校验路径：范围必须是当前可折的前沿，参数被拒就不建块、状态不动。
      // allowTail：这份摘要是按它被写下时的前沿写的，前沿之后又长了的内容不算缺口
      const out = applyCompression({
        state: next,
        messages: opts.messages,
        ranges: parsed.ranges,
        config: opts.config,
        metaToolNames,
        callKey: key,
        now: opts.now,
        allowTail: true,
      });
      if (out.blocksCreated > 0) {
        next = out.state || next;
        applied++;
        status = "applied";
      } else {
        status = "refused";
      }
    }
    memo[key] = status;
    handled.push({ key, status, at: f.i });
  }
  if (handled.length > 0) {
    const keys = Object.keys(memo);
    const kept = {};
    for (let i = Math.max(0, keys.length - TEXT_CALL_MEMO); i < keys.length; i++) kept[keys[i]] = memo[keys[i]];
    // 一块都没建成时 next 还是入参那个对象：浅拷贝一份再写备忘录，不改调用方的 state
    next = { ...next, meta: { ...(next.meta || {}), textCalls: kept } };
  }
  return { state: next, handled, applied };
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
