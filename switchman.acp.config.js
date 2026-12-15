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

  // 软保护区：三条规则都只保护结尾的连续后缀（取并集），全部为 0 时才不留尾。
  //   preserveRecentSteps     结尾最近 N「步」不折（默认 3）：一步 = 模型一次输出所在的原子（思考 + 工具调用 + 工具结果），
  //                            从第 N 步起点到消息末尾全部保留，夹在其中的用户消息与 system-reminder 也一并留下
  //   preserveRecentMessages  结尾至少 N 条可见消息（默认 0）
  //   preserveRecentTokens    从结尾往前累计到 N token 为止（默认 0）
  // 留尾的代价：摘要块插在保护尾之前，保护尾的缓存会在每次折叠时失效一次（保留最近几步的固有开销）。
  preserveRecentSteps: 3,
  preserveRecentMessages: 0,
  preserveRecentTokens: 0,

  // 严格前沿追加：T1 折叠只能从最后一个固定块之后紧接着全量覆盖到保护尾起点，禁止跳空、前插或局部截尾
  appendOnly: true,
  // 强制折叠时的协议级 tool_choice 策略：
  //   "escalate"（默认）首轮走强制指令（保本轮前缀缓存），若模型未执行则次轮升级协议级强锁 compress（带 400 自动熔断）
  //   "always"          触发当轮即启用协议级 tool_choice 强锁
  //   "off"             仅靠强制指令与每轮持续追打，不改 tool_choice
  forceToolChoice: "escalate",

  // 折叠轮的思考等级：带强制压缩指令的那一轮只要求写摘要，不值得按任务档位长思考（写摘要的草稿本来就会
  // 原样写进调用参数，思考越长越浪费）。只在带 nudge 的那一轮生效，只改请求体里已有的思考参数：
  //   "min"（默认）  降到当前模型支持的最低档——网关只能从请求体里已有的参数判断：effort 类档位
  //                  （Anthropic output_config.effort、Chat reasoning_effort、Responses reasoning.effort）降为 low
  //                  （none / minimal 只有部分模型支持，不贸然用）；budget_tokens / max_tokens / thinkingBudget
  //                  降到 LOW_THINKING_BUDGET；Gemini thinkingLevel 降为 minimal；请求里只有开关、没有档位时
  //                  （GLM 式 thinking.type）退到关闭
  //   "off"          该轮关闭思考
  //   "keep"         不动请求里的思考参数
  // 出异常时本会话自动熔断为 keep（state.meta.thinkingUnsupported）：降档后上游返回 400（同 ids 重试）、
  // 模型把调用写成了回复正文（见 switchman.acp.index.js 的 recoverTextToolCalls）、或降过思考的那一轮回复里
  // 一个工具调用都没发——实测 glm-5.4 在 low 档的折叠轮会偶发后两种情况。
  compressThinking: "min",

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

function str(v, def, allowed) {
  return typeof v === "string" && allowed.indexOf(v) >= 0 ? v : def;
}

/** 把用户配置合并到默认值上，每项都夹到合理区间（写错退回默认，绝不抛错） */
export function resolveAcpConfig(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const D = ACP_DEFAULTS;
  // "low" 是 "min" 的旧名（上一版的默认值），读到时按 "min" 处理
  const thinkingMode = str(r.compressThinking, D.compressThinking, ["min", "low", "off", "keep"]);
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
    preserveRecentSteps: Math.round(num(r.preserveRecentSteps, D.preserveRecentSteps, 0, 1000)),
    preserveRecentMessages: Math.round(num(r.preserveRecentMessages, D.preserveRecentMessages, 0, 1000)),
    preserveRecentTokens: Math.round(num(r.preserveRecentTokens, D.preserveRecentTokens, 0, 100000000)),
    appendOnly: typeof r.appendOnly === "boolean" ? r.appendOnly : D.appendOnly,
    forceToolChoice: str(r.forceToolChoice, D.forceToolChoice, ["escalate", "always", "off"]),
    compressThinking: thinkingMode === "low" ? "min" : thinkingMode,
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
