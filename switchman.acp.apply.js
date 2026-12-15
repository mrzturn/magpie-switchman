// 应用一次 compress 调用：把若干范围折成压缩块（对应 bili 的 applyCompression）。
//
// 每个范围独立成败，一个范围出错不影响其余；但状态只在至少成功一个时才保留——
// 调用方拿到的要么是全部成功块都落盘的状态，要么是原封不动的旧状态。
//
// 分层规则（resolveTargetTier）：
//   以消息 ref 为边界（m…–m…）  → 目标层 T1，产出 T1 块；范围里已有的 T1 块被并入新块（合并），
//                                 更高层的块原样保留（自动拆分）
//   以块 id 为边界（b…–b…）      → 目标层 = 所指块里最低的那一层，产出「目标层 + 1」的块
//                                 （T1 → T2 蒸馏，T2 → T3 再浓缩，最高 T3），范围内的同层块全部并入
//
// 结构安全：
//   - 范围先向外扩到原子边界（工具调用与其结果、推理与正文不分家）；
//   - 不可折的原子与受保护的原子是硬边界：在范围开头的跳过，在中间的把范围截断到它之前。

import { allocateBlockId, blockById, activeBlocks, coveredMessageIds } from "./switchman.acp.state.js";
import { refToIndex, blockRefToIndex, indexToRef, BLOCKED_REF } from "./switchman.acp.refs.js";
import { computeAtomIds, atomBounds, snapToAtoms } from "./switchman.acp.atoms.js";
import { computeProtection } from "./switchman.acp.protect.js";
import { computeFrontierRange } from "./switchman.acp.recommend.js";
import { countMessageTokens, numericRefOf, refOf, isSynthetic, isUnfoldableCore } from "./switchman.acp.message.js";
import { countSummaryTokens } from "./switchman.acp.nudge.js";
import { isRetiredPointer } from "./switchman.acp.parse.js";
import { isTextToolCall } from "./switchman.acp.textcall.js";

/** 摘要太长时工具结果里最多回显的范围数 */
const LISTED_RANGES = 3;

function byRefNumber(a, b) {
  return refToIndex(a) - refToIndex(b);
}

/** 两个 ref 按序号升序排列 */
export function orderedRefPair(a, b) {
  return byRefNumber(a, b) <= 0 ? [a, b] : [b, a];
}

/** 一条消息是否在结构上不允许折叠（原子层面：原子里有任一条不可折或 BLOCKED，整个原子都不可折） */
function atomUnfoldable(messages, state, atomIds, atom, metaToolNames) {
  for (let i = 0; i < messages.length; i++) {
    if (atomIds[i] !== atom) continue;
    const m = messages[i];
    // 模型写成回复正文的 compress 调用不是真的调用：有数字 ref 也不可折
    if (m && !isSynthetic(m) && (isUnfoldableCore(m, metaToolNames) || isTextToolCall(m, metaToolNames) || refOf(state, m) === BLOCKED_REF)) return true;
  }
  return false;
}

/**
 * 找出 frontier 里未被本批 T1 覆盖到的首尾 ref，用于给出精确可操作的报错。
 * allowTail：只要求盖住的部分从前沿起点起连续，盖住的部分之后才开始的原子算留尾、不算缺口
 * （补执行正文形式的调用时用：那份摘要是按当时的前沿写的，前沿之后又长了半截不该让整份摘要作废，留尾交给下一次折叠）。
 */
function missingFrontierSpan(messages, state, atomIds, frontier, coveredAtoms, allowTail) {
  const missing = new Set();
  const firstIdx = new Map();
  let lastCovered = -1;
  if (allowTail) {
    for (let i = frontier.startIndex; i <= frontier.endIndex; i++) {
      const a = atomIds[i];
      if (!firstIdx.has(a)) firstIdx.set(a, i);
      if (coveredAtoms.has(a)) lastCovered = i;
    }
  }
  for (let i = 0; i < frontier.foldableAtoms.length; i++) {
    const a = frontier.foldableAtoms[i];
    if (coveredAtoms.has(a)) continue;
    if (allowTail && firstIdx.get(a) > lastCovered) continue;
    missing.add(a);
  }
  if (missing.size === 0) return null;
  let first = null;
  let last = null;
  for (let i = frontier.startIndex; i <= frontier.endIndex; i++) {
    if (!missing.has(atomIds[i])) continue;
    const ref = numericRefOf(state, messages[i]);
    if (!ref) continue;
    if (!first) first = ref;
    last = ref;
  }
  return first ? (first === last ? first : first + "–" + last) : null;
}

/** 块的覆盖范围在当前消息列表里的首尾下标（消息都不在本次请求里时返回 null） */
function blockSpan(block, indexById) {
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < block.effectiveMessageIds.length; i++) {
    const at = indexById.get(block.effectiveMessageIds[i]);
    if (at === undefined) continue;
    if (lo < 0 || at < lo) lo = at;
    if (at > hi) hi = at;
  }
  return lo < 0 ? null : { lo, hi };
}

/**
 * input: { state, messages, ranges, config, metaToolNames, callKey, now }
 *   messages 是本次请求的完整核心消息列表（未裁剪的原始日志）
 * 返回 { outcome, blocksCreated, result, ranges }；outcome 取 "applied" | "partial" | "refused"。
 */
export function applyCompression(input) {
  const { messages, config, metaToolNames, callKey, now } = input;
  const original = input.state;
  // 在草稿上操作：一个范围都没成功时，原状态一个字节都不变
  const state = JSON.parse(JSON.stringify(original));
  const atomIds = computeAtomIds(messages);
  const bounds = atomBounds(atomIds);
  const protection = computeProtection(messages, state, config, atomIds, metaToolNames);
  const appendOnly = config.appendOnly !== false;
  // 严格前沿追加模式：在应用任何范围前锁定当前唯一合法的前沿区间（系统提示词 + 固定前缀 + 已有固定块之后的全部可折内容）
  const frontier = appendOnly ? computeFrontierRange(messages, original, config, { atomIds, protection, metaToolNames }) : null;
  const indexById = new Map();
  for (let i = 0; i < messages.length; i++) indexById.set(messages[i].id, i);

  const errors = [];
  const created = [];
  const perRange = [];
  const coveredFrontierAtoms = new Set();
  let hadT1Spec = false;
  let prevT1EndIndex = -1;
  let directChars = 0;
  let consumedAny = false;

  for (let r = 0; r < input.ranges.length; r++) {
    const spec = input.ranges[r];
    const isBlockSpec = blockRefToIndex(spec.startId) !== null || blockRefToIndex(spec.endId) !== null;
    if (!isBlockSpec) hadT1Spec = true;
    try {
      const out = applySingleRange({ spec, state, messages, config, metaToolNames, callKey, now, atomIds, bounds, protection, indexById, appendOnly, frontier });
      if (out.error) {
        errors.push(out.error);
        perRange.push({ startId: spec.startId, endId: spec.endId, error: out.error });
      } else if (appendOnly && !isBlockSpec && prevT1EndIndex >= 0 && out.span.startIndex <= prevT1EndIndex) {
        const msg = `Range ${spec.startId}–${spec.endId} is out of order or overlaps an earlier range in this batch. Append-only folding requires strictly sequential ranges covering ${frontier.startRef}–${frontier.endRef}.`;
        return { outcome: "refused", blocksCreated: 0, ranges: perRange, result: "No blocks created.\nErrors:\n- " + msg };
      } else {
        created.push(out.block);
        directChars += out.directChars;
        consumedAny = consumedAny || out.consumed;
        if (!isBlockSpec && out.collectedAtoms) {
          for (const a of out.collectedAtoms) coveredFrontierAtoms.add(a);
          prevT1EndIndex = Math.max(prevT1EndIndex, out.span.endIndex);
        }
        perRange.push({
          startRef: out.block.startRef,
          endRef: out.block.endRef,
          blockId: out.block.blockId,
          tier: out.block.tier,
          tokensSaved: out.saved,
          notes: out.notes,
        });
      }
    } catch (e) {
      const msg = "Range " + spec.startId + "–" + spec.endId + " failed: " + String(e && e.message ? e.message : e);
      errors.push(msg);
      perRange.push({ startId: spec.startId, endId: spec.endId, error: msg });
    }
  }

  // 严格前沿追加硬校验：本批 T1 折叠必须原子性地覆盖前沿全量（无前插、无跳空、无留尾）
  if (appendOnly && hadT1Spec && created.length > 0 && frontier) {
    const missing = missingFrontierSpan(messages, state, atomIds, frontier, coveredFrontierAtoms, input.allowTail === true);
    if (missing) {
      const msg =
        `Append-only folding requires compressing the ENTIRE frontier range ${frontier.startRef}–${frontier.endRef} without gaps or partial ranges (uncovered: ${missing}). ` +
        `Compress the full range ${frontier.startRef}–${frontier.endRef} in one call.`;
      return {
        outcome: "refused",
        blocksCreated: 0,
        ranges: perRange,
        result: "No blocks created.\nErrors:\n- " + msg,
      };
    }
  }

  // 硬门槛：没有任何块参与（纯原文折叠）时，直接原文总量必须达到 minCompressRange
  if (created.length > 0 && !consumedAny && config.minCompressRange > 0 && directChars < config.minCompressRange) {
    return {
      outcome: "refused",
      blocksCreated: 0,
      ranges: perRange,
      result:
        `No blocks created.\nErrors:\n- Total compressible content too small (${directChars} chars across ${created.length} range(s), min ${config.minCompressRange}). ` +
        "Combine more messages into one range, or wait until more history accumulates.",
    };
  }

  if (created.length === 0) {
    return {
      outcome: "refused",
      blocksCreated: 0,
      ranges: perRange,
      result: "No blocks created.\nErrors:\n" + errors.map((e) => "- " + e).join("\n"),
    };
  }

  // 成功：清除强制挂起锁并重置压缩基线，增长从压缩后的水位重新起算
  state.stats.compressionCount += created.length;
  let savedTotal = 0;
  for (let i = 0; i < created.length; i++) savedTotal += created[i].compressedTokens - created[i].summaryTokens;
  state.stats.tokensCompressed += savedTotal;
  state.nudge.lastPerMessageNudgeTokens = 0;
  state.nudge.lastNudgeShownTokens = 0;
  state.nudge.lastShownByTier = {};
  state.nudge.pendingTier = null;
  state.nudge.pendingAttempts = 0;
  if (state.meta) delete state.meta.pendingForcedToolChoice;

  const listed = created.slice(0, LISTED_RANGES).map((b) => b.startRef + "–" + b.endRef).join(", ");
  const more = created.length > LISTED_RANGES ? ` (+${created.length - LISTED_RANGES} more)` : "";
  let result = `[Compressed ${listed}${more} → ${created.length} block(s), ~${Math.round(savedTotal).toLocaleString("en-US")} tokens saved.]`;
  if (errors.length > 0) result += "\nErrors:\n" + errors.map((e) => "- " + e).join("\n");

  return { outcome: errors.length > 0 ? "partial" : "applied", blocksCreated: created.length, ranges: perRange, result, state, blocks: created };
}

function applySingleRange(ctx) {
  const { spec, state, messages, config, metaToolNames, callKey, now, atomIds, bounds, protection, indexById, appendOnly, frontier } = ctx;
  const summary = (spec.summary || "").trim();
  const topic = (spec.topic || "").trim();
  if (summary.length < config.minSummaryLength) {
    return { error: `Summary too short for ${spec.startId}–${spec.endId} (${summary.length} chars, min ${config.minSummaryLength}). Write a real summary.` };
  }
  if (summary.length > config.maxSummaryLength) {
    return { error: `Summary too long for ${spec.startId}–${spec.endId} (${summary.length} chars, max ${config.maxSummaryLength}). Compress in smaller batches.` };
  }
  if (isRetiredPointer(summary)) {
    return { error: `That is a retired-call pointer, not a summary, for ${spec.startId}–${spec.endId}. Write what the range actually covered.` };
  }

  // —— 1. 解析边界 ——
  const startIsBlock = blockRefToIndex(spec.startId) !== null;
  const endIsBlock = blockRefToIndex(spec.endId) !== null;
  let spanLo = -1;
  let spanHi = -1;
  let namedBlocks = [];
  let explicitTargetTier = 1;
  if (startIsBlock || endIsBlock) {
    if (!(startIsBlock && endIsBlock)) {
      return { error: `Mixed boundaries ${spec.startId}–${spec.endId}: both must be message refs (m…) or both block ids (b…).` };
    }
    const lo = Math.min(blockRefToIndex(spec.startId), blockRefToIndex(spec.endId));
    const hi = Math.max(blockRefToIndex(spec.startId), blockRefToIndex(spec.endId));
    for (const b of state.blocks) if (b.active) {
      const n = Number(b.blockId.slice(1));
      if (n >= lo && n <= hi) namedBlocks.push(b);
    }
    if (namedBlocks.length === 0) return { error: `No active blocks found in range ${spec.startId}–${spec.endId}. Run acp_status to see the block ledger.` };
    // 目标层优先按两端显式点名的活动块定（取较低层），否则退回区间内活动块最低层；
    // 扫描边界只按不高于目标层的块计算，避免编号夹在中间的更高层块（如 b3–b32 里的 T2 块 b28）把起点拉偏。
    const startBlock = blockById(state, spec.startId);
    const endBlock = blockById(state, spec.endId);
    const boundaryTiers = [];
    if (startBlock && startBlock.active) boundaryTiers.push(startBlock.tier);
    if (endBlock && endBlock.active) boundaryTiers.push(endBlock.tier);
    explicitTargetTier =
      boundaryTiers.length > 0
        ? Math.min.apply(null, boundaryTiers)
        : namedBlocks.reduce((m, b) => Math.min(m, b.tier), 3);
    const spanBlocks = namedBlocks.filter((b) => b.tier <= explicitTargetTier);
    if (spanBlocks.length === 0) return { error: `No active blocks found in range ${spec.startId}–${spec.endId}. Run acp_status to see the block ledger.` };
    const loRef = spanBlocks.reduce((m, b) => Math.min(m, refToIndex(b.startRef)), Infinity);
    const hiRef = spanBlocks.reduce((m, b) => Math.max(m, refToIndex(b.endRef)), 0);
    spanLo = indexById.get(state.messageRefs.byRef[indexToRef(loRef)]);
    spanHi = indexById.get(state.messageRefs.byRef[indexToRef(hiRef)]);
    // 起止消息可能已被宿主裁掉：退回按 ref 序号找范围里最近存在的消息
    if (spanLo === undefined || spanHi === undefined) {
      spanLo = -1;
      spanHi = -1;
      for (let i = 0; i < messages.length; i++) {
        const ref = numericRefOf(state, messages[i]);
        if (!ref) continue;
        const n = refToIndex(ref);
        if (n >= loRef && n <= hiRef) {
          if (spanLo < 0) spanLo = i;
          spanHi = i;
        }
      }
      if (spanLo < 0) return { error: `None of the messages covered by ${spec.startId}–${spec.endId} are in the current history.` };
    }
  } else {
    const sRef = refToIndex(spec.startId);
    const eRef = refToIndex(spec.endId);
    if (sRef === null || eRef === null) return { error: `Invalid range ${spec.startId}–${spec.endId}: use message refs (m…) or block ids (b…).` };
    const sId = state.messageRefs.byRef[indexToRef(sRef)];
    const eId = state.messageRefs.byRef[indexToRef(eRef)];
    const a = sId !== undefined ? indexById.get(sId) : undefined;
    const b = eId !== undefined ? indexById.get(eId) : undefined;
    if (a === undefined || b === undefined) {
      return { error: `Unknown or no-longer-present ref in ${spec.startId}–${spec.endId}. Use only refs of visible messages.` };
    }
    spanLo = Math.min(a, b);
    spanHi = Math.max(a, b);
  }

  // —— 2. 扩到原子边界 ——
  let span = snapToAtoms(spanLo, spanHi, bounds);
  const notes = [];

  // —— 3. 逐原子收集 ——
  const covered = coveredMessageIds(state);
  const members = []; // 新折进去的可见消息
  const nested = new Map(); // 完全落在范围内的活动块
  const collectedAtoms = [];
  let truncated = false;
  for (let i = span.startIndex; i <= span.endIndex; ) {
    const atom = atomIds[i];
    const aStart = bounds.start[i];
    const aEnd = bounds.end[i];
    const unfoldable = atomUnfoldable(messages, state, atomIds, atom, metaToolNames);
    const isProtected = protection.atomProtected[atom];
    if (unfoldable || isProtected) {
      // 不可折原子（图片/不透明内容、历史 compress 元调用、固定首段）在块蒸馏或前沿追加模式中原位跳过不截断，
      // 避免中间夹杂的一张图片或失败元调用把后续几十轮可折历史抛下；保护区（只在尾端）仍作为硬边界截断。
      if (unfoldable && !isProtected && ((startIsBlock && endIsBlock) || appendOnly)) {
        i = aEnd + 1;
        continue;
      }
      // 硬边界：在范围开头的跳过；在中间的截断到它之前
      if (members.length === 0 && nested.size === 0) {
        i = aEnd + 1;
        continue;
      }
      span.endIndex = aStart - 1;
      truncated = true;
      const firstRef = numericRefOf(state, messages[aStart]);
      notes.push(`Range truncated before ${firstRef || "protected content"}: it is protected or cannot be folded. Fold that part in a separate call if it is still listed.`);
      break;
    }
    // 严格前沿追加模式下的 T1（消息边界）禁止触碰、前插或重折任何位于 frontierMinIndex 之前的已有固定块区间
    if (appendOnly && !startIsBlock && !endIsBlock) {
      if (!frontier) {
        return { error: `Nothing foldable after the current fixed blocks for ${spec.startId}–${spec.endId}.` };
      }
      if (aStart < frontier.frontierMinIndex) {
        return {
          error:
            `Range ${spec.startId}–${spec.endId} overlaps or precedes existing fixed block(s). ` +
            `Append-only folding must start at ${frontier.startRef} and cover the full frontier ${frontier.startRef}–${frontier.endRef}.`,
        };
      }
    }
    let atomAdded = false;
    for (let j = aStart; j <= aEnd; j++) {
      const m = messages[j];
      if (!m || isSynthetic(m)) continue;
      const ref = numericRefOf(state, m);
      if (!ref) continue;
      if (covered.has(m.id)) {
        // 已在某个活动块里：块完全落在范围内才算并入，否则原样保留
        const owner = activeBlocks(state).find((b) => b.effectiveMessageIds.indexOf(m.id) >= 0);
        if (owner) {
          const bs = blockSpan(owner, indexById);
          if (bs && bs.lo >= span.startIndex && bs.hi <= span.endIndex) nested.set(owner.blockId, owner);
          else if (!nested.has(owner.blockId)) {
            // 跨出范围的块：保留，它的消息不算新折的
          }
        }
        continue;
      }
      members.push(m);
      atomAdded = true;
    }
    if (atomAdded) collectedAtoms.push(atom);
    i = aEnd + 1;
  }

  if (span.startIndex > span.endIndex || (members.length === 0 && nested.size === 0)) {
    return {
      error: `Nothing foldable in ${spec.startId}–${spec.endId}: the range is protected, already compressed, or too recent. Choose from the ranges listed in the nudge.`,
    };
  }
  // 截断后开头可能留了空原子，重新对齐
  span = snapToAtoms(span.startIndex, span.endIndex, bounds);

  // —— 4. 分层 ——
  const nestedList = Array.from(nested.values());
  let targetTier = 1;
  if (startIsBlock && endIsBlock) {
    targetTier = explicitTargetTier;
  } else {
    for (const b of nestedList) if (b.tier < targetTier) targetTier = b.tier;
  }
  const outputTier = startIsBlock && endIsBlock ? Math.min(3, targetTier + 1) : 1;
  const consumed = nestedList.filter((b) => b.tier <= targetTier);
  const kept = nestedList.filter((b) => b.tier > targetTier);
  if (kept.length > 0) notes.push(`Kept ${kept.length} higher-tier block(s) outside the fold: ${kept.map((b) => b.blockId).join(", ")}.`);

  // —— 5. 组装块 ——
  // 有效消息 = 新折进去的可见消息 + 被并入块的有效消息，按原顺序排列
  const effectiveIds = new Set(members.map((m) => m.id));
  for (const b of consumed) for (const id of b.effectiveMessageIds) effectiveIds.add(id);
  const effectiveMessageIds = [];
  for (let i = 0; i < messages.length; i++) if (effectiveIds.has(messages[i].id)) effectiveMessageIds.push(messages[i].id);
  if (effectiveMessageIds.length === 0) {
    return { error: `Nothing foldable in ${spec.startId}–${spec.endId}.` };
  }
  let startRef = null;
  let endRef = null;
  for (const id of effectiveMessageIds) {
    const ref = numericRefOf(state, messages[indexById.get(id)]);
    if (!ref) continue;
    if (!startRef || byRefNumber(ref, startRef) < 0) startRef = ref;
    if (!endRef || byRefNumber(ref, endRef) > 0) endRef = ref;
  }

  let compressedTokens = 0;
  let directChars = 0;
  for (const m of members) {
    compressedTokens += countMessageTokens(m);
    directChars += (m.text || "").length;
  }
  for (const b of consumed) compressedTokens += b.compressedTokens;
  const summaryTokens = countSummaryTokens(summary);

  const block = {
    blockId: allocateBlockId(state),
    startRef,
    endRef,
    summary,
    topic,
    tier: outputTier,
    directMessageIds: members.map((m) => m.id),
    directBlockIds: consumed.map((b) => b.blockId),
    effectiveMessageIds,
    compressedTokens,
    summaryTokens,
    active: true,
    // 创建这个块的那次 compress 调用（content 的哈希），视图据此把旧调用换成短指针
    callKey: callKey || null,
    createdAt: typeof now === "number" ? now : Date.now(),
  };
  state.blocks.push(block);
  for (const b of consumed) b.active = false;

  return {
    block,
    saved: compressedTokens - summaryTokens,
    directChars,
    consumed: consumed.length > 0,
    notes,
    span,
    collectedAtoms,
  };
}

/** 取消一个块的覆盖（decompress 的 expand）：块回到未激活状态，它盖住的消息重新可见 */
export function deactivateBlock(state, blockId) {
  const b = blockById(state, blockId);
  if (!b) return null;
  if (b.active) {
    b.active = false;
    b.deactivatedAt = Date.now();
    // 被它并入的子块不再恢复：它们的内容已经写进了这个块的摘要
  }
  return b;
}
