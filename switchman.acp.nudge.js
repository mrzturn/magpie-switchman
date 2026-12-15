// 触发决策与 nudge 文案（对应 bili 的 decideNudge + renderNudgeText）。
//
// 三层触发，逐层判断：
//   压力层  usage ≥ 75%：每轮发 nudge，直到上下文回落到线以下；≥ 95% 紧急
//   增长层  自上次锚点以来累计增长 ≥ 增长门（默认 22.5K），且某一层的可压缩质量达到门槛
//           T1 ≥ 一个步长（50K）；T2/T3 ≥ 步长 × 1.5（75K）且压得过下一层
//   升级带  usage 在 [70%, 75%)：T2/T3 的质量达到半个步长就提前蒸馏
//
// 每次注入都盖戳：lastNudgeShownTokens = 当前 token 数、该层的 lastShownByTier。
// 压缩成功后这些戳清零（见 apply），于是增长重新从压缩后的水位起算。

import { activeBlocks } from "./switchman.acp.state.js";
import {
  COMPRESS_PHILOSOPHY,
  HOW_TO_COMPRESS_RULES,
  LANGUAGE_PRESERVATION_RULE,
  TIER2_DISTILL_RULES,
  TIER3_CONDENSE_RULES,
} from "./switchman.acp.rules.js";
import { resolveGrowthTokens, resolveMinPressureBenefit } from "./switchman.acp.config.js";
import { estimateTokens } from "./switchman.tokens.js";
import { refToIndex } from "./switchman.acp.refs.js";

const DEFAULT_T2_GUIDANCE =
  "Your tier-1 compression summaries have accumulated. Distill them into a single denser tier-2 summary. Use block IDs as boundaries (startId and endId as bN). Any raw (uncompressed) messages sitting between the boundary blocks are absorbed into the tier-2 block as well — apply HOW TO COMPRESS to those raw messages and the TIER 2 distillation rules to the existing summaries, so the whole span is covered and nothing is lost.";
const DEFAULT_T3_GUIDANCE =
  "Your tier-2 compression summaries have accumulated. Condense them further into a tier-3 ultra-condensed summary. Use block IDs as boundaries (startId and endId as bN). Any raw (uncompressed) messages sitting between the boundary blocks are absorbed into the tier-3 block as well — apply HOW TO COMPRESS to those raw messages and the TIER 3 condensation rules to the existing summaries, so the whole span is covered and nothing is lost.";
// 每次调用 compress 都会让提供方的前缀缓存从折叠点起作废、把剩余历史重新计费一次，
// 所以所有范围必须并进一次调用。这条提醒是静态的一行，不随范围数展开。
export const ONE_CALL_HINT =
  "MANDATORY APPEND-ONLY FOLD — ONE call, ONE string: call `compress` NOW as your ONLY tool call for this turn — a real tool call, never a line of reply text — covering the ENTIRE listed frontier range without gaps or partial ranges. Partial or skipped ranges will be rejected by the gateway.";
// Anthropic 形态的请求容易让模型把摘要写成回复正文——<analysis>/<summary> 标签，或者干脆把调用本身
// `compress({...})` 当成一行文字写出来（低思考档下更常见）：那样没有工具调用，这一轮就结束了，会话停在原地，
// 下一轮还会照着模仿。这条点名失败形态和要求的形状。文案里不要给出「名字(参数)」这种可以直接抄成正文的调用样子。
const ANTHROPIC_LANE_NOTE =
  "Write the summary ONLY as the `compress` tool's `content` argument, sent as a real `tool_use` block. Never emit `<analysis>` or `<summary>` tags in your reply text, and never type the call itself as text (a tool name followed by parentheses in your reply) — reply text is not executed, and a reply without a tool call ends the turn.";

/** 四段规则文本；languagePreservation 打开时在各段末尾追加「保持语言」规则 */
export function resolvePrompts(config) {
  if (!config.languagePreservation) {
    return {
      compressPhilosophy: COMPRESS_PHILOSOPHY,
      howToCompressRules: HOW_TO_COMPRESS_RULES,
      tier2DistillRules: TIER2_DISTILL_RULES,
      tier3CondenseRules: TIER3_CONDENSE_RULES,
    };
  }
  return {
    compressPhilosophy: COMPRESS_PHILOSOPHY + "\n- " + LANGUAGE_PRESERVATION_RULE,
    howToCompressRules: HOW_TO_COMPRESS_RULES + "\n\n" + LANGUAGE_PRESERVATION_RULE,
    tier2DistillRules: TIER2_DISTILL_RULES + "\n\n" + LANGUAGE_PRESERVATION_RULE,
    tier3CondenseRules: TIER3_CONDENSE_RULES + "\n\n" + LANGUAGE_PRESERVATION_RULE,
  };
}

/** 一段文本的 token 数（摘要用，按正文密度） */
export function countSummaryTokens(text) {
  return estimateTokens(text || "", "text");
}

/**
 * 各层的可压缩质量：
 *   T1 = 推荐范围里达到 minCompressRange 的那些的 token 合计
 *   T2 = 全部活动 T1 块的摘要 token 合计
 *   T3 = 全部活动 T2 块的摘要 token 合计
 */
export function pendingByTier(state, effectiveRanges) {
  const live = activeBlocks(state);
  const t1 = [];
  const t2 = [];
  for (let i = 0; i < live.length; i++) {
    if (live[i].tier === 1) t1.push(live[i]);
    else if (live[i].tier === 2) t2.push(live[i]);
  }
  let eff = 0;
  for (let i = 0; i < effectiveRanges.length; i++) eff += effectiveRanges[i].tokens;
  let t2Pen = 0;
  for (let i = 0; i < t1.length; i++) t2Pen += t1[i].summaryTokens || 0;
  let t3Pen = 0;
  for (let i = 0; i < t2.length; i++) t3Pen += t2[i].summaryTokens || 0;
  return {
    1: { pending: eff, targetBlocks: [], count: effectiveRanges.length },
    2: { pending: t2Pen, targetBlocks: t1, count: t1.length },
    3: { pending: t3Pen, targetBlocks: t2, count: t2.length },
  };
}

/**
 * 这个请求要不要发 nudge、发哪一层。
 *   limit             窗口（token）
 *   tokenCount        当前上下文的 token 数；tokenCountSource 是 "usage" 或 "estimate"
 *   effectiveRanges   推荐范围里真正可折的那些
 * 不修改 state（戳记由调用方在注入时盖）。
 */
export function decideNudge(input) {
  const { config, state, limit, tokenCount, tokenCountSource, effectiveRanges } = input;
  const usage = limit > 0 ? tokenCount / limit : 0;
  const step = resolveGrowthTokens(limit, config);
  const minPressureBenefit = resolveMinPressureBenefit(limit, config);
  const overLimit = usage >= config.maxContextLimitPct;
  const emergencyOverride = usage >= config.emergencyThresholdPct;
  const pressure = overLimit || emergencyOverride;
  // 连续用估算值顶替实测读数的轮数（每有一轮实测就清零）
  const estimateHoldStreak = tokenCountSource === "estimate" ? (state.nudge.estimateHoldStreak || 0) + 1 : 0;
  if (estimateHoldStreak > 0) state.nudge.estimateHoldStreak = estimateHoldStreak;
  else delete state.nudge.estimateHoldStreak;
  const pressureDeferredNoSample =
    pressure &&
    tokenCountSource === "estimate" &&
    config.requireUsageSampleForPressure !== false &&
    estimateHoldStreak <= config.maxEstimateHoldRounds;

  const st = state.nudge;
  const baseline = st.lastPerMessageNudgeTokens;
  // 增长参考点：上次 nudge → 上次的基线 → 当前（会话刚开始时增长从 0 起算）
  const growthReference = st.lastNudgeShownTokens > 0 ? st.lastNudgeShownTokens : baseline > 0 ? baseline : tokenCount;
  const growthFloor = Math.max(config.minGrowthFloor, Math.round(config.minGrowthRatio * step));
  const growthSinceReference = tokenCount - growthReference;

  const tiers = pendingByTier(state, effectiveRanges);
  const tier2Threshold = Math.round(step * config.tier2GrowthMultiplier);
  const tierThresholds = { 1: step, 2: tier2Threshold, 3: tier2Threshold };
  const t1Eff = tiers[1].pending;
  const t2Pen = tiers[2].pending;
  const t3Pen = tiers[3].pending;

  const escalationBandActive = !pressure && config.tiersEnabled && usage >= config.maxContextLimitPct - 0.05 && usage < config.maxContextLimitPct;
  let escalationBand = false;
  // 冷启动门票：还没有任何锚点时，usage ≥ 45% 且某一层质量已达一个步长
  const firstSightMassReady =
    st.lastNudgeShownTokens === 0 && baseline === 0 && usage >= config.minContextLimitPct && Math.max(t1Eff, t2Pen, t3Pen) >= step;
  const growthReady = firstSightMassReady || growthSinceReference >= growthFloor;
  const t2CountReady = tiers[2].count >= config.tier2Trigger;
  const t3CountReady = tiers[3].count >= config.tier3Trigger;
  // 同一层两次触发之间至少隔一个增长门
  const cadenceMet = (tier) => {
    const last = st.lastShownByTier[tier];
    return last === undefined || last === 0 || tokenCount - last >= growthFloor;
  };

  const decision = {
    shouldInject: false,
    tier: null,
    reason: "idle",
    mandatory: false,
    overdue: false,
    attempts: 0,
    forceToolChoice: false,
    contextUsage: usage,
    growthSinceReference,
    nudgeGrowthTokens: step,
    growthFloor,
    tierThresholds,
    breakdown: { t1Eff, t2Pen, t3Pen, overLimit, emergencyOverride, growthSinceReference, escalationBand },
  };
  const shouldForceTool = (attempts) => {
    if (state.meta && state.meta.toolChoiceUnsupported) return false;
    if (config.forceToolChoice === "always") return true;
    if (config.forceToolChoice === "off") return false;
    // 默认 "escalate"：第 1 轮不改 tool_choice 以保全本轮前缀缓存，模型未执行则第 2 轮起物理强锁 compress
    return attempts >= 2;
  };
  const inject = (tier, reason, overdue) => {
    const attempts = overdue ? (st.pendingAttempts || 0) + 1 : 1;
    decision.shouldInject = true;
    decision.tier = tier;
    decision.reason = reason;
    decision.mandatory = true;
    decision.overdue = !!overdue;
    decision.attempts = attempts;
    decision.forceToolChoice = shouldForceTool(attempts);
  };

  // —— 0. 强制挂起锁：上一轮已触发折叠但模型未执行，本轮立刻继续强制追打，绝不等下一个增长门 ——
  const pendingTier = st.pendingTier;
  const pendingHasTarget =
    (pendingTier === 1 && t1Eff > 0) ||
    (pendingTier === 2 && config.tiersEnabled && tiers[2].count > 0) ||
    (pendingTier === 3 && config.tiersEnabled && tiers[3].count > 0);
  if (pendingTier && pendingHasTarget) {
    inject(
      pendingTier,
      `mandatory-overdue T${pendingTier} (attempt #${(st.pendingAttempts || 0) + 1}, pending ${tiers[pendingTier].pending})`,
      true,
    );
  } else if (pressure) {
    if (pressureDeferredNoSample) {
      decision.reason = "pressure-deferred-no-usage-sample";
    } else {
      // 压力层：谁的可压缩量最大就压谁
      let best = null;
      let bestPending = 0;
      for (let t = 1; t <= (config.tiersEnabled ? 3 : 1); t++) {
        if (tiers[t].pending > bestPending) {
          bestPending = tiers[t].pending;
          best = t;
        }
      }
      if (best !== null && bestPending >= minPressureBenefit) {
        inject(best, best === 1 ? `T1 effective ${t1Eff} >= pressure benefit ${minPressureBenefit}` : `T${best} distill: pending ${bestPending} >= pressure benefit ${minPressureBenefit}`, false);
      } else {
        decision.reason = `pressure-no-benefit: max pending ${bestPending} < ${minPressureBenefit}`;
      }
    }
  } else if (growthReady) {
    if (t1Eff >= tierThresholds[1]) {
      inject(1, `T1 effective ${t1Eff} >= ${tierThresholds[1]}, growth ${growthSinceReference}`, false);
    } else if (config.tiersEnabled && (t2CountReady || (t2Pen >= tierThresholds[2] && t2Pen > t1Eff)) && cadenceMet(2)) {
      inject(2, `T2 distill ready: ${tiers[2].count} tier-1 blocks (${t2Pen} tokens)`, false);
    } else if (config.tiersEnabled && (t3CountReady || (t3Pen >= tierThresholds[3] && t3Pen > t2Pen && t3Pen > t1Eff)) && cadenceMet(3)) {
      inject(3, `T3 condense ready: ${tiers[3].count} tier-2 blocks (${t3Pen} tokens)`, false);
    }
  }

  // 升级带：压力线以下 5 个百分点，T2/T3 的质量达到半个步长就提前蒸馏，
  // 免得 T1 通道压不住时（可压缩量不够）干等上下文撞线
  if (!decision.shouldInject && escalationBandActive) {
    const half = Math.floor(step / 2);
    const t2ok = t2Pen >= half;
    const t3ok = t3Pen >= half;
    if (t2ok || t3ok) {
      escalationBand = true;
      decision.breakdown.escalationBand = true;
      inject(t3ok && t3Pen >= t2Pen ? 3 : 2, `escalation-band T${t3ok && t3Pen >= t2Pen ? 3 : 2} distill`, false);
    }
  }
  decision.tiers = tiers;
  return decision;
}

function formatK(n) {
  return n >= 1000 ? (n / 1000).toFixed(1) + "K" : String(n);
}

function formatBreakdown(bd) {
  if (!bd) return "";
  const parts = [];
  if (bd.system > 0) parts.push(formatK(bd.system) + " system");
  if (bd.tool > 0) parts.push(formatK(bd.tool) + " tool");
  if (bd.summaries > 0) parts.push(formatK(bd.summaries) + " summaries");
  if (bd.text > 0) parts.push(formatK(bd.text) + " text");
  const growth = bd.growth > 0 ? "\n+" + formatK(bd.growth) + " since last nudge" : "";
  return "Context breakdown: " + parts.join(" | ") + growth;
}

function refNumber(ref) {
  const n = refToIndex(ref);
  return n === null ? 0 : n;
}

/** 范围清单（按位置从旧到新；可折的与受保护的合在一张表里，保持时间顺序） */
export function formatRanges(compressible, protectedRanges) {
  if (compressible.length === 0 && protectedRanges.length === 0) {
    return "[No specific ranges detected — compress any consumed content.]";
  }
  const entries = [];
  for (let i = 0; i < compressible.length; i++) {
    const r = compressible[i];
    entries.push({ lo: r.startRef, hi: r.endRef, pos: r.startIndex, count: r.count, tokens: r.tokens, userMsgs: r.userMsgs || 0, toolMsgs: r.toolMsgs || 0, protectedTokens: 0 });
  }
  for (let i = 0; i < protectedRanges.length; i++) {
    const r = protectedRanges[i];
    entries.push({ lo: r.startRef, hi: r.endRef, pos: r.startIndex, count: r.count, tokens: r.tokens, userMsgs: 0, toolMsgs: 0, protectedTokens: r.tokens });
  }
  entries.sort((a, b) => a.pos - b.pos || refNumber(a.lo) - refNumber(b.lo));
  const merged = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const last = merged[merged.length - 1];
    // 位置相邻（间隔 ≤ 1 个槽位）的条目并成一行
    if (last && e.pos <= last.endPos + 1) {
      if (refNumber(e.hi) > refNumber(last.hi)) last.hi = e.hi;
      if (refNumber(e.lo) < refNumber(last.lo)) last.lo = e.lo;
      last.endPos = Math.max(last.endPos, e.pos + e.count - 1);
      last.count += e.count;
      last.tokens += e.tokens;
      last.userMsgs += e.userMsgs;
      last.toolMsgs += e.toolMsgs;
      last.protectedTokens += e.protectedTokens;
    } else {
      merged.push(Object.assign({ endPos: e.pos + e.count - 1 }, e));
    }
  }
  const lines = [];
  for (let i = 0; i < merged.length; i++) {
    const e = merged[i];
    const total = e.toolMsgs + e.userMsgs;
    const toolPct = total > 0 ? Math.round((e.toolMsgs / total) * 100) : 0;
    const textPct = 100 - toolPct;
    const userNote = e.userMsgs > 0 ? " · " + e.userMsgs + " user msg" + (e.userMsgs > 1 ? "s" : "") : "";
    if (e.protectedTokens > 0) {
      lines.push(`  ${e.lo}–${e.hi}  ${e.count} msgs  ${formatK(e.tokens)} [${formatK(Math.max(0, e.tokens - e.protectedTokens))} compressible | ${formatK(e.protectedTokens)} protected]${userNote}`);
    } else {
      lines.push(`  ${e.lo}–${e.hi}  ${e.count} msgs  ${formatK(e.tokens)} [tool ${toolPct}% | text ${textPct}%]${userNote}`);
    }
  }
  return `Compressible ranges (${merged.length}, oldest first):\n${lines.join("\n")}`;
}

function formatTierTargetBlocks(blocks) {
  if (blocks.length === 0) return "Target blocks: (none — no tier blocks found)";
  const lines = blocks.map((b) => {
    const st = b.summaryTokens || 0;
    const topic = b.topic ? `  "${b.topic}"` : "";
    return `  ${b.blockId}  ${b.effectiveMessageIds.length} msgs  ${formatK(b.compressedTokens)}→${formatK(st)}${topic}`;
  });
  return `Target ${blocks[0].tier === 1 ? "tier-1" : "tier-2"} blocks to distill (${blocks.length}):\n${lines.join("\n")}`;
}

const BLOCK_MAP_MAX_SHOWN = 8;

function formatBlockMap(blocks) {
  if (blocks.length === 0) return "";
  const hidden = Math.max(0, blocks.length - BLOCK_MAP_MAX_SHOWN);
  const shown = hidden > 0 ? blocks.slice(-BLOCK_MAP_MAX_SHOWN) : blocks;
  const items = shown.map((b) => `${b.blockId}=${b.startRef}–${b.endRef}${b.tier > 1 ? ` t${b.tier}` : ""}`);
  const prefix = hidden > 0 ? `…+${hidden} older · ` : "";
  return `Active blocks (${blocks.length}): ${prefix}${items.join(" · ")}`;
}

function compact(parts) {
  while (parts.length > 0 && parts[0] === "") parts.shift();
  return parts;
}

/**
 * 把决策渲染成发给模型的 nudge 文本。
 *   toolName  compress 工具在这个客户端里的实际名字（ZCode 会给 MCP 工具加前缀）
 *   protocol  "anthropic" 时追加「摘要只写在 content 参数里」的附注
 */
export function renderNudgeText(decision, options) {
  const opts = options || {};
  const prompts = opts.prompts || resolvePrompts({});
  const toolName = opts.toolName || "compress";
  const say = (s) => s.replace(/`compress`/g, "`" + toolName + "`");
  const breakdownStr = formatBreakdown(decision.breakdown);
  const rangesStr = formatRanges(decision.compressibleRanges || [], decision.protectedRanges || []);
  const blockMapStr = formatBlockMap(decision.activeBlocks || []);
  // 与 bili 一致：这条附注只对 Anthropic 形态的协议附带（见 ANTHROPIC_LANE_NOTE 的说明），其它协议不附带
  const laneNote = opts.protocol === "anthropic" ? say(ANTHROPIC_LANE_NOTE) : null;
  const isEmergency = !!(decision.breakdown && (decision.breakdown.emergencyOverride || decision.breakdown.overLimit));
  const isOverdue = !!decision.overdue;
  const attempts = decision.attempts || 1;
  const philosophy = prompts.compressPhilosophy;
  const rules = say(prompts.howToCompressRules);

  if (decision.tier !== null && decision.tier >= 2) {
    const isT2 = decision.tier === 2;
    const targets = decision.tiers ? decision.tiers[decision.tier].targetBlocks : [];
    const blockList = formatTierTargetBlocks(targets);
    const startId = targets.length > 0 ? targets[0].blockId : "b1";
    const endId = targets.length > 0 ? targets[targets.length - 1].blockId : "b5";
    const triggerLine = isEmergency
      ? `[EMERGENCY — MANDATORY TIER ${decision.tier} ${isT2 ? "DISTILLATION" : "CONDENSATION"}] Context limit reached — STOP other tool calls and distill NOW.`
      : isOverdue
        ? `[MANDATORY TIER ${decision.tier} ${isT2 ? "DISTILLATION" : "CONDENSATION"} OVERDUE — ATTEMPT #${attempts}] You skipped the previous mandatory compression. STOP all other tool calls and execute this distillation NOW.`
        : `[MANDATORY — TIER ${decision.tier} ${isT2 ? "DISTILLATION" : "CONDENSATION"} TRIGGER] STOP other tool calls for this turn and distill NOW.`;
    const guidance = isT2 ? DEFAULT_T2_GUIDANCE : DEFAULT_T3_GUIDANCE;
    return {
      voice: isEmergency || isOverdue ? "emergency" : "mandatory",
      text: compact([
        triggerLine,
        "",
        philosophy,
        "",
        breakdownStr,
        "",
        guidance,
        blockList,
        `REQUIRED CALL NOW: a REAL tool call to \`${toolName}\` with input { "content": "${startId}–${endId} optional topic\\nsummary markdown..." } — never as reply text.`,
        "",
        rules,
        "",
        isT2 ? prompts.tier2DistillRules : prompts.tier3CondenseRules,
        "",
        laneNote,
      ])
        .filter((p) => p !== null)
        .join("\n"),
    };
  }

  const frontier = decision.compressibleRanges && decision.compressibleRanges.length > 0 ? decision.compressibleRanges[0] : null;
  const exactRange = frontier ? `${frontier.startRef}–${frontier.endRef}` : null;
  const directive = exactRange
    ? `REQUIRED ACTION THIS TURN:\n` +
      `1. STOP all other tool calls, file edits, and normal replies for this turn.\n` +
      `2. Call \`${toolName}\` NOW as your SOLE tool call, covering the ENTIRE append-only frontier range \`${exactRange}\` (all content after the system prompt and existing fixed blocks, up to the preserved recent steps — NO gaps, NO partial range; the preserved steps after it stay unfolded).\n` +
      `3. This must be a REAL tool call: tool name \`${toolName}\`, input { "content": "${exactRange} <short topic>\\n<self-contained summary markdown>" }. NEVER write it as reply text — text is not executed, ends the turn, and leaves the compression undone.\n` +
      `4. Partial or skipped ranges will be REJECTED. Once \`${toolName}\` succeeds, immediately resume the task from the summary.`
    : say(ONE_CALL_HINT);

  if (isEmergency) {
    return {
      voice: "emergency",
      text: compact([
        "⚠️ [EMERGENCY — MANDATORY COMPRESSION REQUIRED] Context limit reached — compress the ENTIRE frontier NOW before any other action.\n\n" + philosophy,
        "",
        breakdownStr,
        "",
        directive,
        "",
        rangesStr,
        blockMapStr ? "" : null,
        blockMapStr || null,
        "",
        rules,
        "",
        say(ONE_CALL_HINT),
        "",
        laneNote,
      ])
        .filter((p) => p !== null)
        .join("\n"),
    };
  }

  const banner = isOverdue
    ? `⚠️ [MANDATORY COMPRESSION OVERDUE — ATTEMPT #${attempts}] Compression is REQUIRED immediately — do NOT ignore or defer again. Context will keep growing and invalidate prompt cache until you complete this fold.`
    : `[MANDATORY COMPRESSION REQUIRED] Compression threshold reached — execute append-only full-frontier summarization NOW to preserve prompt cache.`;

  return {
    voice: isOverdue ? "emergency" : "mandatory",
    text: compact([
      banner,
      "",
      philosophy,
      "",
      breakdownStr,
      "",
      directive,
      "",
      rangesStr,
      blockMapStr ? "" : null,
      blockMapStr || null,
      "",
      rules,
      "",
      say(ONE_CALL_HINT),
      "",
      laneNote,
    ])
      .filter((p) => p !== null)
      .join("\n"),
  };
}

/** 注入强制折叠提示时盖的戳：置上挂起锁（直到建块成功才清除），同时记录锚点与次数 */
export function stampNudgeShown(state, tokenCount, tier) {
  state.nudge.lastNudgeShownTokens = tokenCount;
  const byTier = state.nudge.lastShownByTier || {};
  byTier[tier] = tokenCount;
  state.nudge.lastShownByTier = byTier;
  state.nudge.compressionNudges = (state.nudge.compressionNudges || 0) + 1;
  state.nudge.pendingTier = tier;
  state.nudge.pendingAttempts = (state.nudge.pendingAttempts || 0) + 1;
}

/**
 * 戳记只下不上（每轮都做，不管发不发 nudge）：所有锚点都是「低水位线」，
 * 只随观测到的 token 数下移、从不上移。于是增长量总是从最近的水谷往上量：
 * 会话的第一轮把基线钉在起点的 token 数上，此后增长 = 当前 − 起点；
 * 压缩后上下文回落，基线跟着落到新的水谷，下一轮增长从那里重新起算。
 */
export function rideDownStamps(state, tokenCount) {
  const st = state.nudge;
  let changed = false;
  if (st.lastPerMessageNudgeTokens === 0 || tokenCount < st.lastPerMessageNudgeTokens) {
    st.lastPerMessageNudgeTokens = tokenCount;
    changed = true;
  }
  if (st.lastNudgeShownTokens > 0 && tokenCount < st.lastNudgeShownTokens) {
    st.lastNudgeShownTokens = tokenCount;
    changed = true;
  }
  const stamps = st.lastShownByTier || {};
  let drifted = false;
  for (const k in stamps) if (stamps[k] > tokenCount) drifted = true;
  if (drifted) {
    const lowered = {};
    for (const k in stamps) lowered[k] = Math.min(stamps[k], tokenCount);
    st.lastShownByTier = lowered;
    changed = true;
  }
  return changed;
}
