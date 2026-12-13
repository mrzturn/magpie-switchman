// 摘要内核的配置：默认值逐项对齐 billion-context acp-kernel 的 defaultConfig
// （kernel/src/config.ts，2026-12 主干）。阈值全部是绝对 token 数、不随窗口放大。
//
// 触发规则（增长层，日常主力）：
//   自上次锚点以来的累计增长 ≥ 增长门 = max(minGrowthFloor, minGrowthRatio × 增长步长)
//   且 T1 可压缩质量 ≥ 一个步长（growthTokens）。
//   默认：增长步长 50000，增长门 = max(20000, 0.45 × 50000) = 22500，T1 需 ≥ 50000。
//
// 压力层：usage ≥ maxContextLimitPct（75%）每轮发 nudge；≥ emergencyThresholdPct（95%）紧急。

export const ACP_DEFAULTS = {
  // 增长步长 = clamp(limit × growthRatio, growthFloor, growthCap)
  growthRatio: 0.05,
  growthFloor: 50000,
  growthCap: 50000,
  // 增长门的下限与比例
  minGrowthFloor: 20000,
  minGrowthRatio: 0.45,
  // T2 / T3 的质量门槛 = 增长步长 × 这个倍数（默认 75000）
  tier2GrowthMultiplier: 1.5,
  // 压力层与紧急线
  maxContextLimitPct: 0.75,
  minContextLimitPct: 0.45,
  emergencyThresholdPct: 0.95,
  // 压力层是否等实测 usage：没有实测读数时，估算值最多顶这几轮
  requireUsageSampleForPressure: true,
  maxEstimateHoldRounds: 2,

  // 分层：T2 = 蒸馏 T1 块，T3 = 再浓缩 T2 块
  tiersEnabled: true,
  tier2Trigger: 1000,
  tier3Trigger: 2000,

  // 软保护区：结尾至少这么多条消息，且累计到这么多 token 为止
  preserveRecentMessages: 3,
  preserveRecentTokens: 5000,

  // 一次折叠的硬门槛（字符数）与摘要长度（字符数）
  minCompressRange: 5000,
  maxSummaryLength: 20000,
  minSummaryLength: 50,

  // 首条用户消息固定不动（同 bili 的 pinFirst）
  pinFirst: true,
  // 是否给可见消息渲染 <acp> 标签
  injectRefs: true,
  // 摘要保持与原对话相同的语言（在规则文本后追加「保持语言」规则）
  languagePreservation: false,
};

function num(v, def, lo, hi) {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (typeof n !== "number" || !isFinite(n)) return def;
  return n < lo ? lo : n > hi ? hi : n;
}

/** 把用户配置合并到默认值上，每项都夹到合理区间（写错退回默认，绝不抛错） */
export function resolveAcpConfig(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const D = ACP_DEFAULTS;
  return {
    growthRatio: num(r.growthRatio, D.growthRatio, 0, 1),
    growthFloor: Math.round(num(r.growthFloor, D.growthFloor, 1000, 10000000)),
    growthCap: Math.round(num(r.growthCap, D.growthCap, 1000, 10000000)),
    minGrowthFloor: Math.round(num(r.minGrowthFloor, D.minGrowthFloor, 0, 10000000)),
    minGrowthRatio: num(r.minGrowthRatio, D.minGrowthRatio, 0, 10),
    tier2GrowthMultiplier: num(r.tier2GrowthMultiplier, D.tier2GrowthMultiplier, 0.1, 20),
    maxContextLimitPct: num(r.maxContextLimitPct, D.maxContextLimitPct, 0.05, 1),
    minContextLimitPct: num(r.minContextLimitPct, D.minContextLimitPct, 0, 1),
    emergencyThresholdPct: num(r.emergencyThresholdPct, D.emergencyThresholdPct, 0.05, 1),
    requireUsageSampleForPressure: typeof r.requireUsageSampleForPressure === "boolean" ? r.requireUsageSampleForPressure : D.requireUsageSampleForPressure,
    maxEstimateHoldRounds: Math.round(num(r.maxEstimateHoldRounds, D.maxEstimateHoldRounds, 0, 100)),
    tiersEnabled: typeof r.tiersEnabled === "boolean" ? r.tiersEnabled : D.tiersEnabled,
    tier2Trigger: Math.round(num(r.tier2Trigger, D.tier2Trigger, 1, 1000000)),
    tier3Trigger: Math.round(num(r.tier3Trigger, D.tier3Trigger, 1, 1000000)),
    preserveRecentMessages: Math.round(num(r.preserveRecentMessages, D.preserveRecentMessages, 0, 1000)),
    preserveRecentTokens: Math.round(num(r.preserveRecentTokens, D.preserveRecentTokens, 0, 100000000)),
    minCompressRange: Math.round(num(r.minCompressRange, D.minCompressRange, 0, 100000000)),
    maxSummaryLength: Math.round(num(r.maxSummaryLength, D.maxSummaryLength, 200, 1000000)),
    minSummaryLength: Math.round(num(r.minSummaryLength, D.minSummaryLength, 0, 10000)),
    pinFirst: typeof r.pinFirst === "boolean" ? r.pinFirst : D.pinFirst,
    injectRefs: typeof r.injectRefs === "boolean" ? r.injectRefs : D.injectRefs,
    languagePreservation: typeof r.languagePreservation === "boolean" ? r.languagePreservation : D.languagePreservation,
  };
}

/** 增长步长：clamp(limit × ratio, floor, cap) */
export function resolveGrowthTokens(limit, config) {
  const scaled = Math.round(limit * config.growthRatio);
  const lo = Math.min(config.growthFloor, config.growthCap);
  const hi = Math.max(config.growthFloor, config.growthCap);
  return scaled < lo ? lo : scaled > hi ? hi : scaled;
}

/** 压力层注入至少要能回收这么多 token 才值得（max(5000, 1% 窗口)） */
export function resolveMinPressureBenefit(limit, config) {
  return Math.max(5000, Math.round(limit * 0.01));
}
