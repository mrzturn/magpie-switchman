// 推荐区间：把还没折、且允许折的历史切成可以交给模型压缩的段。
//
// 默认（appendOnly = true）严格采用「前沿连续追加」模型：
//   - 找到所有当前活动块覆盖到的最晚消息下标 maxCoveredIdx（无块时为 -1）；
//   - 只从 maxCoveredIdx 之后的原子开始扫描，绝不推荐插在已有固定块之前或之间的区间；
//   - 不可折原子（system、图片等 opaque、元工具调用、pinFirst 所在原子）原位跳过，不切段；
//   - 遇到尾端软保护原子停止；
//   - 将前沿到尾端保护区之前的全部可折原子合成「唯一一段连续前沿区间」，彻底杜绝跳空与局部随机折。
// 仅在显式配置 appendOnly = false 时才回退到旧式多段切分。

import { activeBlocks, coveredMessageIds } from "./switchman.acp.state.js";
import { countMessageTokens, isSynthetic, numericRefOf, refOf, isUnfoldableCore } from "./switchman.acp.message.js";
import { BLOCKED_REF } from "./switchman.acp.refs.js";
import { isTextToolCall } from "./switchman.acp.textcall.js";

/** 用户回合起点处分段前，当前段至少要积累的原子数（仅 appendOnly = false 时使用） */
const MIN_ATOMS_PER_SEGMENT = 3;

/** 所有当前活动块覆盖消息在当前 messages 中的最大下标（无活动块时为 -1） */
export function maxCoveredMessageIndex(messages, state) {
  const live = activeBlocks(state);
  if (live.length === 0) return -1;
  const covered = new Set();
  for (let i = 0; i < live.length; i++) {
    const ids = live[i].effectiveMessageIds;
    for (let j = 0; j < ids.length; j++) covered.add(ids[j]);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && covered.has(messages[i].id)) return i;
  }
  return -1;
}

/** 扫描单个原子的起止区间与可折属性 */
function inspectAtom(messages, state, start, end, covered, metaToolNames) {
  let unfoldable = false;
  let coveredAll = true;
  let hasToolResult = false;
  let tokens = 0;
  let chars = 0;
  let firstRef = null;
  let lastRef = null;
  let count = 0;
  for (let i = start; i <= end; i++) {
    const m = messages[i];
    if (!m || isSynthetic(m)) continue;
    // 原子内含任一不可折核心或被 pinFirst/元工具标为 BLOCKED 的消息，整颗原子都不可折
    // 模型写成回复正文的 compress 调用不是真的调用，与元工具调用同样对待：不折进摘要，由视图层摘掉
    if (isUnfoldableCore(m, metaToolNames) || refOf(state, m) === BLOCKED_REF || isTextToolCall(m, metaToolNames)) unfoldable = true;
    if (!covered.has(m.id)) coveredAll = false;
    if (m.contentType === "tool-result") hasToolResult = true;
    tokens += countMessageTokens(m);
    chars += (m.text || "").length;
    const ref = numericRefOf(state, m);
    if (ref) {
      count++;
      if (!firstRef) firstRef = ref;
      lastRef = ref;
    }
  }
  return { unfoldable, coveredAll, hasToolResult, tokens, chars, firstRef, lastRef, count };
}

/**
 * 计算唯一的前沿可折区间（固定前缀 + 已有固定块之后，到尾端保护区之前的全部可折内容）。
 * 无可折内容时返回 null。
 * 返回的对象附带 foldableAtoms（原子号数组）与 frontierMinIndex（maxCoveredIdx + 1），供 applyCompression 严格校验。
 */
export function computeFrontierRange(messages, state, config, context) {
  const { atomIds, protection, metaToolNames } = context;
  const covered = coveredMessageIds(state);
  const atomCount = protection.atomProtected.length;
  const maxCoveredIdx = maxCoveredMessageIndex(messages, state);
  const frontierMinIndex = maxCoveredIdx + 1;

  let cur = null;
  const foldableAtoms = [];
  let cursor = 0;
  for (let a = 0; a < atomCount; a++) {
    while (cursor < atomIds.length && atomIds[cursor] !== a) cursor++;
    const start = cursor;
    while (cursor < atomIds.length && atomIds[cursor] === a) cursor++;
    const end = cursor - 1;
    if (start > end) continue;
    // 严格追加：跳过已覆盖区及其之前的一切原子（绝不往已有固定块之前插新块；
    // 若原子横跨 frontierMinIndex 即 start < frontierMinIndex <= end 同样跳过，
    // 与 applyCompression 中 aStart < frontierMinIndex 校验保持严格一致，防止自相矛盾死锁）
    if (start < frontierMinIndex) continue;

    // 碰到尾端保护区立即止步（保护区只在末尾，不会切出中间洞）
    if (protection.atomProtected[a]) break;

    const info = inspectAtom(messages, state, start, end, covered, metaToolNames);
    // 不可折原子（如中间的图片或历史 compress 元调用）或已覆盖原子原位跳过，不中断前沿连续收集
    if (info.unfoldable || info.coveredAll || info.count === 0) continue;

    const isUserTurn = messages[start].role === "user" && !info.hasToolResult;
    if (!cur) {
      cur = {
        startRef: info.firstRef,
        endRef: info.lastRef,
        startIndex: start,
        endIndex: end,
        tokens: 0,
        chars: 0,
        count: 0,
        userMsgs: 0,
        toolMsgs: 0,
        gapBefore: false,
        frontierMinIndex,
        foldableAtoms,
      };
    }
    cur.endRef = info.lastRef;
    cur.endIndex = end;
    cur.tokens += info.tokens;
    cur.chars += info.chars;
    cur.count += info.count;
    if (isUserTurn) cur.userMsgs++;
    if (info.hasToolResult) cur.toolMsgs++;
    foldableAtoms.push(a);
  }
  return cur;
}

/** 逐个原子扫描出的原始段（未合并，仅 appendOnly = false 旧模式使用） */
function rawRanges(messages, state, config, atomIds, protection, metaToolNames) {
  const covered = coveredMessageIds(state);
  const atomCount = protection.atomProtected.length;
  const ranges = [];
  let cur = null;
  let atomsInSegment = 0;
  let gapBefore = false;
  const flush = (hard) => {
    if (cur) ranges.push(cur);
    cur = null;
    atomsInSegment = 0;
    gapBefore = hard;
  };

  let cursor = 0;
  for (let a = 0; a < atomCount; a++) {
    while (cursor < atomIds.length && atomIds[cursor] !== a) cursor++;
    const start = cursor;
    while (cursor < atomIds.length && atomIds[cursor] === a) cursor++;
    const end = cursor - 1;
    if (start > end) continue;

    const info = inspectAtom(messages, state, start, end, covered, metaToolNames);
    if (info.unfoldable || protection.atomProtected[a]) {
      flush(true);
      continue;
    }
    if (info.coveredAll || info.count === 0) continue;

    const isUserTurn = messages[start].role === "user" && !info.hasToolResult;
    if (isUserTurn && atomsInSegment >= MIN_ATOMS_PER_SEGMENT) flush(false);

    if (!cur) {
      cur = { startRef: info.firstRef, endRef: info.lastRef, startIndex: start, endIndex: end, tokens: 0, chars: 0, count: 0, userMsgs: 0, toolMsgs: 0, gapBefore };
    }
    cur.endRef = info.lastRef;
    cur.endIndex = end;
    cur.tokens += info.tokens;
    cur.chars += info.chars;
    cur.count += info.count;
    if (isUserTurn) cur.userMsgs++;
    if (info.hasToolResult) cur.toolMsgs++;
    atomsInSegment++;
    gapBefore = false;
  }
  flush(false);
  return ranges;
}

/** 把相邻的段并起来，直到累计 token 达到 threshold（一段已经达到就不再并） */
export function mergeRangesToThreshold(ranges, thresholdTokens) {
  const out = [];
  let batch = [];
  let batchTokens = 0;
  const emit = () => {
    if (batch.length === 0) return;
    if (batch.length === 1) out.push(batch[0]);
    else {
      const head = batch[0];
      const last = batch[batch.length - 1];
      out.push({
        startRef: head.startRef,
        endRef: last.endRef,
        startIndex: head.startIndex,
        endIndex: last.endIndex,
        tokens: batchTokens,
        chars: batch.reduce((s, r) => s + r.chars, 0),
        count: batch.reduce((s, r) => s + r.count, 0),
        userMsgs: batch.reduce((s, r) => s + r.userMsgs, 0),
        toolMsgs: batch.reduce((s, r) => s + r.toolMsgs, 0),
        gapBefore: head.gapBefore,
        merged: batch.length,
      });
    }
    batch = [];
    batchTokens = 0;
  };
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (batch.length === 0) {
      batch.push(r);
      batchTokens = r.tokens;
      continue;
    }
    if (!r.gapBefore && batchTokens < thresholdTokens) {
      batch.push(r);
      batchTokens += r.tokens;
    } else {
      emit();
      batch.push(r);
      batchTokens = r.tokens;
    }
  }
  emit();
  return out;
}

/**
 * 计算可压缩区间。
 * 返回 { compressible, effective, effectiveTokens, frontier }
 * 默认 appendOnly = true：compressible 至多包含唯一一段前沿全量区间，保证无跳空、无留尾。
 */
export function buildCompressibleRanges(messages, state, config, context) {
  if (config.appendOnly !== false) {
    const frontier = computeFrontierRange(messages, state, config, context);
    const compressible = frontier ? [frontier] : [];
    const effective = frontier && (config.minCompressRange <= 0 || frontier.chars >= config.minCompressRange) ? [frontier] : [];
    const effectiveTokens = effective.length > 0 ? effective[0].tokens : 0;
    return { compressible, effective, effectiveTokens, frontier };
  }
  const { atomIds, protection, metaToolNames } = context;
  const raw = rawRanges(messages, state, config, atomIds, protection, metaToolNames);
  const threshold = context.mergeThresholdTokens || 50000;
  const compressible = mergeRangesToThreshold(raw, threshold);
  const effective = config.minCompressRange > 0 ? compressible.filter((r) => r.chars >= config.minCompressRange) : compressible.slice();
  let effectiveTokens = 0;
  for (let i = 0; i < effective.length; i++) effectiveTokens += effective[i].tokens;
  return { compressible, effective, effectiveTokens, frontier: compressible[0] || null };
}
