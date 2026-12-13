// 推荐区间：把还没折、且允许折的历史切成可以交给模型压缩的段（对应 bili 的 buildCompressibleRanges）。
//
// 以原子为单位扫描：
//   - 不可折的原子（system、图片、元工具调用、固定不动的首条消息）和受保护的原子是硬间隔，两侧不合并；
//   - 已经在活动块里的原子直接跳过（它不是间隔，前后的段可以隔着一个块合并）；
//   - 遇到用户回合的起点、且当前段已累计 3 个原子时，另起一段——让段大致贴着任务边界；
// 然后把相邻的小段并起来（并到增长步长为止），不足 minCompressRange 字符的段不单独计入可压缩量
// （应用时它会因为太小被拒，推荐里就不该拿它充数）。

import { coveredMessageIds } from "./switchman.acp.state.js";
import { countMessageTokens, isSynthetic, numericRefOf } from "./switchman.acp.message.js";
import { isUnfoldableCore } from "./switchman.acp.message.js";
import { atomHasToolResult } from "./switchman.acp.protect.js";

/** 用户回合起点处分段前，当前段至少要积累的原子数 */
const MIN_ATOMS_PER_SEGMENT = 3;

/** 逐个原子扫描出的原始段（未合并） */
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
    // 原子号按首次出现递增且连续，所以每个原子是一段连续区间：游标单向推进
    while (cursor < atomIds.length && atomIds[cursor] !== a) cursor++;
    const start = cursor;
    while (cursor < atomIds.length && atomIds[cursor] === a) cursor++;
    const end = cursor - 1;
    if (start > end) continue;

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
      if (isUnfoldableCore(m, metaToolNames)) unfoldable = true;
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
    // 不可折或受保护：硬间隔
    if (unfoldable || protection.atomProtected[a]) {
      flush(true);
      continue;
    }
    // 已经整段在活动块里：跳过，不算间隔
    if (coveredAll || count === 0) continue;

    // 用户回合的起点：当前段已有若干原子时另起一段
    const isUserTurn = messages[start].role === "user" && !hasToolResult;
    if (isUserTurn && atomsInSegment >= MIN_ATOMS_PER_SEGMENT) flush(false);

    if (!cur) {
      cur = { startRef: firstRef, endRef: lastRef, startIndex: start, endIndex: end, tokens: 0, chars: 0, count: 0, userMsgs: 0, toolMsgs: 0, gapBefore };
    }
    cur.endRef = lastRef;
    cur.endIndex = end;
    cur.tokens += tokens;
    cur.chars += chars;
    cur.count += count;
    if (isUserTurn) cur.userMsgs++;
    if (hasToolResult) cur.toolMsgs++;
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
    // 只有不隔着硬间隔的相邻段才并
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
 * 返回 { compressible: 合并后的段, effective: 其中字符数达到 minCompressRange 的段,
 *        effectiveTokens: effective 的 token 合计（T1 可压缩质量） }
 */
export function buildCompressibleRanges(messages, state, config, context) {
  const { atomIds, protection, metaToolNames } = context;
  const raw = rawRanges(messages, state, config, atomIds, protection, metaToolNames);
  // 相邻小段并到增长步长为止
  const threshold = context.mergeThresholdTokens || 50000;
  const compressible = mergeRangesToThreshold(raw, threshold);
  const effective = config.minCompressRange > 0 ? compressible.filter((r) => r.chars >= config.minCompressRange) : compressible.slice();
  let effectiveTokens = 0;
  for (let i = 0; i < effective.length; i++) effectiveTokens += effective[i].tokens;
  return { compressible, effective, effectiveTokens };
}
